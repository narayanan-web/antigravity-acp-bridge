import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { runAgent, TaskError } from './acp.mjs';
import { createChatPool } from './chat-pool.mjs';
import { chatPath, chatResponse, ChatRequestError, model as defaultModel, modelList, parseChat } from './openai.mjs';

const modelsPath = '/v1/models';
const chatBodyLimit = 8 * 1024 * 1024;
const maxChatCallers = 8;
const maxPendingWrites = 4 * 1024 * 1024;

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function reply(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

async function readChatBody(request) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, 'unsupported_media_type', 'Use application/json.');
  }
  const tooLarge = () => new HttpError(413, 'body_too_large', 'Request body exceeds 8 MiB.');
  if (Number(request.headers['content-length']) > chatBodyLimit) throw tooLarge();
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > chatBodyLimit) throw tooLarge();
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new HttpError(400, 'invalid_json', 'Body must be valid UTF-8 JSON.');
  }
}

function chatKey(modelId, messages) {
  // Key order within objects is irrelevant. Message and content array order is significant.
  const input = JSON.stringify([modelId ?? null, messages], (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  });
  return createHash('sha256').update(input).digest('hex');
}

export function createTaskServer({
  token, timeoutMs = 180_000, maxActive = 2, maxQueued = 2, warmSessions = 0, aliasModel,
  shutdown = new AbortController().signal, log,
}) {
  if (!/^[A-Za-z0-9_-]{32,}$/.test(token ?? '')) {
    throw new Error('Set ACP_TASK_TOKEN to at least 32 letters, digits, underscores or hyphens.');
  }
  const expected = Buffer.from(`Bearer ${token}`);
  if (!Number.isInteger(maxActive) || maxActive < 1 || maxActive > 4) {
    throw new Error('ACP_MAX_ACTIVE must be an integer from 1 to 4.');
  }
  if (!Number.isInteger(warmSessions) || warmSessions < 0 || warmSessions > maxActive) {
    throw new Error('ACP_WARM_SESSIONS must be an integer between 0 and ACP_MAX_ACTIVE.');
  }
  if (!Number.isInteger(maxQueued) || maxQueued < 0) throw new Error('maxQueued must be a nonnegative integer.');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error('timeoutMs must be an integer between 1 and 2147483647.');
  }
  const chatPool = warmSessions ? createChatPool(warmSessions, shutdown) : undefined;
  const activeRequests = new Set();
  const chatTurns = new Map();
  let catalog;
  const queue = [];

  async function acquire(requestId, signal, trace) {
    signal.throwIfAborted();
    if (activeRequests.size < maxActive) {
      activeRequests.add(requestId);
    } else {
      const activeRequestId = activeRequests.values().next().value;
      if (queue.length >= maxQueued) {
        trace('queue_full', { activeRequestId, activeCount: activeRequests.size, queueDepth: queue.length });
        throw new HttpError(503, 'queue_full', 'All Antigravity request slots and the wait queue are full.');
      }
      await new Promise((resolve, reject) => {
        const entry = { requestId, start };
        function cancel() {
          queue.splice(queue.indexOf(entry), 1);
          reject(signal.reason);
        }
        function start() {
          signal.removeEventListener('abort', cancel);
          resolve();
        }
        queue.push(entry);
        signal.addEventListener('abort', cancel, { once: true });
        trace('queued', { activeRequestId, activeCount: activeRequests.size, queueDepth: queue.length });
      });
    }
    return () => release(requestId);
  }

  function release(requestId) {
    activeRequests.delete(requestId);
    const next = queue.shift();
    if (next) {
      activeRequests.add(next.requestId);
      next.start();
    }
  }

  async function executeChat(turn, prompt, modelId, trace) {
    let releaseSlot;
    let outcome;
    const signal = AbortSignal.any([turn.controller.signal, AbortSignal.timeout(timeoutMs), shutdown]);
    try {
      releaseSlot = await acquire(turn.id, signal, trace);
      turn.acquiredAt = Date.now();
      const options = {
        prompt, modelId, signal,
        onPrompt() {
          turn.promptAt = Date.now();
          trace('acp_prompt', { warmSession: turn.warmSession });
        },
        onText(text) {
          if (!text) return;
          turn.firstTextAt ??= Date.now();
          turn.text += text;
          for (const caller of turn.callers) caller.write(text);
        },
      };
      const result = await (chatPool
        ? chatPool.run(options, (ready) => { turn.warmSession = ready; })
        : runAgent(options));
      outcome = { result };
    } catch (error) {
      outcome = { error };
    } finally {
      if (chatTurns.get(turn.key) === turn) chatTurns.delete(turn.key);
      for (const caller of turn.callers) caller.finish(outcome);
      releaseSlot?.();
    }
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000, connectionsCheckingInterval: 1000 }, async (request, response) => {
    const requestId = randomUUID();
    const startedAt = Date.now();
    response.setHeader('X-Request-Id', requestId);
    const trace = (event, fields) => {
      if (!log) return;
      log(JSON.stringify({
        timestamp: new Date().toISOString(), event, requestId, method: request.method,
        path: request.url?.split('?')[0], elapsedMs: Date.now() - startedAt, ...fields,
      }, (key, value) => {
        if (/^(authorization|api[_-]?key|token|password|secret)$/i.test(key)) return '[redacted]';
        if (typeof value !== 'string') return value;
        if (/^data:image\//i.test(value)) return '[inline image omitted]';
        return value.replaceAll(token, '[redacted]');
      }));
    };
    function send(status, body) {
      trace('response', { status, body, timings: timings(), ...chatDetails() });
      reply(response, status, body);
    }
    const isChat = request.url === chatPath;
    const isModels = request.url === modelsPath;
    const aborted = new AbortController();
    response.on('close', () => {
      if (!response.writableEnded) aborted.abort();
    });
    request.on('error', () => aborted.abort());
    let turn;
    let firstTextAt;
    let acquiredAt;
    let enqueuedAt;
    const chatDetails = () => turn ? { sharedTurnId: turn.id, joinCount: turn.joinCount } : {};
    const timings = () => {
      const dispatchedAt = turn?.acquiredAt ?? acquiredAt;
      return {
        ...(dispatchedAt !== undefined ? { queueMs: Math.max(0, dispatchedAt - enqueuedAt) } : {}),
        ...(turn?.promptAt !== undefined ? { acpSetupMs: turn.promptAt - dispatchedAt } : {}),
        ...(firstTextAt !== undefined ? { firstTextMs: firstTextAt - startedAt } : {}),
        ...(turn?.firstTextAt !== undefined ? { promptToFirstTextMs: turn.firstTextAt - turn.promptAt } : {}),
        ...(turn?.warmSession !== undefined ? { warmSession: turn.warmSession } : {}),
      };
    };

    try {
      if (request.url === '/healthz' && request.method === 'GET') {
        send(200, { status: 'ok', ...(chatPool ? { warmChatsReady: chatPool.readyCount() } : {}) });
        return;
      }
      if (!isChat && !isModels) throw new HttpError(404, 'not_found', 'Endpoint not found.');
      const method = isModels ? 'GET' : 'POST';
      if (request.method !== method) {
        response.setHeader('Allow', method);
        throw new HttpError(405, 'method_not_allowed', `Use ${method}.`);
      }
      const supplied = Buffer.from(request.headers.authorization ?? '');
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        response.setHeader('WWW-Authenticate', 'Bearer');
        throw new HttpError(401, 'unauthorized', 'A valid local bearer token is required.');
      }
      if (isModels) {
        if (!(catalog?.expires > Date.now())) {
          enqueuedAt = Date.now();
          const signal = AbortSignal.any([aborted.signal, AbortSignal.timeout(timeoutMs), shutdown]);
          const releaseSlot = await acquire(requestId, signal, trace);
          try {
            acquiredAt = Date.now();
            if (!(catalog?.expires > acquiredAt)) {
              const ids = await runAgent({ listModels: true, signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
              catalog = { body: modelList(ids), expires: Date.now() + 30_000 };
            }
          } finally {
            releaseSlot();
          }
        }
        if (!response.destroyed) send(200, catalog.body);
        return;
      }
      const payload = await readChatBody(request);
      trace('request', { payload });
      const task = parseChat(payload);
      aborted.signal.throwIfAborted();
      shutdown.throwIfAborted();
      const modelId = task.model === defaultModel ? aliasModel : task.model;
      const key = chatKey(modelId, payload.messages);
      enqueuedAt = Date.now();
      turn = chatTurns.get(key);
      const joined = Boolean(turn);
      if (turn?.callers.size >= maxChatCallers) {
        throw new HttpError(503, 'too_many_chat_callers', 'This chat turn already has eight callers.');
      }
      if (!turn) {
        turn = { key, id: requestId, controller: new AbortController(), callers: new Set(), text: '', joinCount: 0 };
        chatTurns.set(key, turn);
      }
      if (joined) {
        turn.joinCount++;
        trace('joined', chatDetails());
      }
      const completion = chatResponse(response, task.includeUsage, modelId ?? task.model);
      const pending = Promise.withResolvers();
      const caller = {
        finish: pending.resolve,
        write(text) {
          if (aborted.signal.aborted || response.destroyed) return;
          firstTextAt ??= Date.now();
          if (!task.stream) return;
          completion.write(text);
          if (response.writableLength > maxPendingWrites) {
            trace('slow_reader', chatDetails());
            response.destroy();
            aborted.abort();
          }
        },
      };
      function detach() {
        turn.callers.delete(caller);
        if (turn.callers.size === 0 && chatTurns.get(key) === turn) {
          chatTurns.delete(key);
          turn.controller.abort();
        }
        pending.resolve({});
      }
      turn.callers.add(caller);
      aborted.signal.addEventListener('abort', detach, { once: true });
      try {
        if (turn.text) caller.write(turn.text);
        if (!joined) void executeChat(turn, task.prompt, modelId, (event, fields) => trace(event, { ...fields, ...chatDetails() }));
        const { error, result } = await pending.promise;
        if (response.destroyed || aborted.signal.aborted) {
          trace('disconnected', { timings: timings(), ...chatDetails() });
          return;
        }
        if (error) throw error;
        if (task.stream) trace('response', { status: 200, transport: 'sse', body: result, timings: timings(), ...chatDetails() });
        const body = completion.complete(result, task.stream);
        if (!task.stream) send(200, body);
      } finally {
        aborted.signal.removeEventListener('abort', detach);
        detach();
      }
    } catch (error) {
      if (response.destroyed) {
        trace('disconnected', { timings: timings(), ...chatDetails() });
        return;
      }
      const failure = error instanceof HttpError || error instanceof ChatRequestError ? error
        : error.name === 'TimeoutError' ? new HttpError(504, 'timeout', 'The Antigravity task timed out.')
        : shutdown.aborted ? new HttpError(503, 'shutting_down', 'The task server is shutting down.')
        : error instanceof TaskError && error.code === 'model_not_found' ? new HttpError(404, error.code, error.message)
        : error instanceof TaskError ? new HttpError(502, error.code, error.message)
        : new HttpError(502, 'agent_error', 'Antigravity could not complete the task. Check the CLI and its sign-in.');
      const body = { error: { code: failure.code, message: failure.message } };
      if (isChat || isModels) body.error.type = failure.status >= 500 ? 'server_error' : 'invalid_request_error';
      if (response.headersSent) {
        trace('response', { status: response.statusCode, transport: 'sse', body, streamedText: turn.text, timings: timings(), ...chatDetails() });
        response.end(`data: ${JSON.stringify(body)}\n\n`);
      } else {
        if (!request.readableEnded) response.setHeader('Connection', 'close');
        send(failure.status, body);
      }
    }
  });
  if (chatPool) {
    server.once('listening', chatPool.fill);
    server.once('close', chatPool.stop);
  }
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const port = Number(process.env.ACP_TASK_PORT ?? '8787');
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid ACP_TASK_PORT.');
    const shutdown = new AbortController();
    const maxActive = Number(process.env.ACP_MAX_ACTIVE ?? '2');
    const server = createTaskServer({
      token: process.env.ACP_TASK_TOKEN, shutdown: shutdown.signal,
      maxActive, warmSessions: Number(process.env.ACP_WARM_SESSIONS ?? maxActive),
      aliasModel: process.env.ACP_DEFAULT_MODEL?.trim() || undefined,
      log: process.env.ACP_LOG_PAYLOADS === '1' ? (line) => console.error(line) : undefined,
    });
    server.on('error', (error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, () => {
        shutdown.abort();
        server.close();
      });
    }
    server.listen(port, '127.0.0.1', () => console.log(`Antigravity ACP bridge listening on http://127.0.0.1:${server.address().port}/v1`));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
