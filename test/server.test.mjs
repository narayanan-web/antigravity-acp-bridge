import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createTaskServer } from '../server.mjs';

const token = 'test_token_not_used_outside_these_tests';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7k0AAAAASUVORK5CYII=';
const fakeAgent = `#!/usr/bin/env node
const { createInterface } = require('node:readline');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const send = (message) => console.log(JSON.stringify({ jsonrpc:'2.0', ...message }));
const chunk = (text, sessionId = 'fake-session') => send({
  method: 'session/update',
  params: { sessionId, update:{ sessionUpdate:'agent_message_chunk', content:{type:'text', text} } },
});
let mode;
let promptId;
let promptCount = 0;
let gate;
const models = { currentModelId:'fixture-base-high', availableModels:[
  {modelId:'fixture-base-high',name:'High'},{modelId:'fixture-base-low',name:'Low'},
] };
const modelConfig = { id:'model', name:'Model', category:'model', type:'select', currentValue:'fixture-base', options:[
  {group:'test',name:'Models',options:[{value:'fixture-base',name:'Base'},{value:'fixture-other',name:'Other'}]},
] };
const effortConfig = { id:'effort', name:'Effort', category:'thought_level', type:'select', currentValue:'high', options:[
  {value:'low',name:'Low'},{value:'high',name:'High'},
] };
createInterface({ input:process.stdin }).on('line', (line) => {
  const { id, method, params, result } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  switch (method) {
    case 'initialize':
      assert.equal(params.protocolVersion, 1);
      reply({ protocolVersion:1, agentCapabilities:{promptCapabilities:{image: !process.env.TEST_ACP_NO_VISION}} });
      break;
    case 'session/new':
      assert.deepEqual(params.mcpServers, []);
      reply({ sessionId:'fake-session', models, ...(!process.env.TEST_ACP_LEGACY ? {configOptions:[modelConfig,effortConfig]} : {}), modes:{currentModeId:'accept-edits',availableModes:[
        {id:'plan',name:'Plan'},{id:'default',name:'Default'},
      ]} });
      break;
    case 'session/set_mode':
      assert.ok(['default','plan'].includes(params.modeId));
      mode = params.modeId;
      reply({});
      break;
    case 'session/set_config_option': {
      const selected = [modelConfig,effortConfig].find((option) => option.id === params.configId);
      assert.ok(selected);
      selected.currentValue = params.value;
      if (selected === effortConfig && process.env.TEST_ACP_MODEL_DRIFT) modelConfig.currentValue = 'fixture-other';
      reply({configOptions:[modelConfig,effortConfig]});
      break;
    }
    case 'session/set_model':
      assert.ok(process.env.TEST_ACP_LEGACY);
      models.currentModelId = params.modelId;
      reply({});
      break;
    case 'session/prompt': {
      assert.equal(++promptCount, 1);
      assert.ok(mode);
      assert.equal(params.sessionId, 'fake-session');
      const task = params.prompt[0].text;
      fs.appendFileSync(process.env.TEST_ACP_PROMPTS, JSON.stringify(params.prompt) + '\\n');
      if (task === 'partial failure') {
        chunk('Partial');
        send({ id, error:{ code:-32603, message:'Fixture upstream error' } });
        break;
      }
      if (task.startsWith('shared ')) {
        if (task !== 'shared before text') chunk('Before ');
        gate = setInterval(() => {
          if (!fs.existsSync(process.env.TEST_ACP_RELEASE)) return;
          clearInterval(gate);
          chunk('after');
          if (task === 'shared error') send({ id, error:{ code:-32603, message:'Fixture upstream error' } });
          else reply({stopReason:'end_turn',usage:{inputTokens:3,outputTokens:2,totalTokens:5}});
        }, 10);
        break;
      }
      if (task === 'Selected model') {
        chunk(process.env.TEST_ACP_LEGACY ? models.currentModelId : modelConfig.currentValue + ':' + effortConfig.currentValue);
        reply({stopReason:'end_turn'});
        break;
      }
      if (task === 'Summarize this fictional decision: Alex owns the demo.') {
        if (mode === 'default') chunk('Alex owns the demo.');
        reply({ stopReason:'end_turn' });
        break;
      }
      if (task === 'Inspect image') {
        assert.deepEqual(params.prompt[1], { type:'image', mimeType:'image/png', data:'${png}' });
        chunk('Image received');
        reply({ stopReason:'end_turn', usage:{inputTokens:3,outputTokens:2,totalTokens:5} });
        break;
      }
      if (task === 'Conversation message from system:') {
        assert.deepEqual(params.prompt.map((part) => part.text), [
          'Conversation message from system:', 'Be brief.',
          'Conversation message from user:', 'First question',
          'Conversation message from assistant:', 'First reply',
          'Conversation message from user:', 'Next question',
        ]);
        chunk('Context received');
        reply({ stopReason:'end_turn' });
        break;
      }
      if (task === 'auth') {
        send({ id, error:{ code:-32000, message:'Authentication required' } });
        break;
      }
      if (task === 'missing') {
        chunk('Another session', 'foreign');
        reply({ stopReason:'end_turn' });
        break;
      }
      if (task === 'wait') {
        chunk('Started');
        break;
      }
      if (task === 'partial') {
        chunk('Partial');
        reply({ stopReason:'max_tokens' });
        break;
      }
      if (task === 'refusal') {
        reply({ stopReason:'refusal' });
        break;
      }
      if (task === 'output limit') {
        chunk('x'.repeat(512 * 1024 + 1));
        break;
      }
      if (task === 'exit before response') {
        process.exit(1);
      }
      if (task === 'permission') {
        promptId = id;
        send({ id:'permission', method:'session/request_permission', params:{
          sessionId:'fake-session', toolCall:{toolCallId:'tool'},
          options:[
            {kind:'allow_once',optionId:'yes',name:'Allow'},
            {kind:'reject_once',optionId:'no',name:'Deny'},
          ],
        } });
        break;
      }
      chunk('One ');
      chunk('task');
      reply({ stopReason:'end_turn' });
      break;
    }
    case 'session/cancel':
      clearInterval(gate);
      fs.writeFileSync(process.env.TEST_ACP_CANCELLED, params.sessionId);
      break;
    case '$/cancel_request':
      break;
    case undefined:
      assert.equal(id, 'permission');
      assert.deepEqual(result, {outcome:{outcome:'selected',optionId:'no'}});
      chunk('Permission rejected');
      send({ id:promptId, result:{stopReason:'end_turn'} });
      break;
    default:
      assert.fail(method);
  }
});
`;

test('HTTP endpoint with real SDK and a fixture ACP agent', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'antigravity-sdk-test-'));
  const path = process.env.PATH;
  const cancelMarker = join(directory, 'cancelled');
  const releaseMarker = join(directory, 'release');
  const promptLog = join(directory, 'prompts');
  await writeFile(promptLog, '');
  await writeFile(join(directory, 'agy'), fakeAgent, { mode: 0o755 });
  process.env.PATH = `${directory}:${path}`;
  process.env.TEST_ACP_CANCELLED = cancelMarker;
  process.env.TEST_ACP_PROMPTS = promptLog;
  process.env.TEST_ACP_RELEASE = releaseMarker;

  const records = [];
  const shutdown = new AbortController();
  const server = createTaskServer({ token, timeoutMs: 1000, maxActive: 1, maxQueued: 1,
    shutdown: shutdown.signal, log: (line) => records.push(JSON.parse(line)) });
  server.prependListener('request', (request, response) => {
    if (request.headers['x-fixture-slow-reader']) {
      Object.defineProperty(response, 'writableLength', { value: 4 * 1024 * 1024 + 1 });
    }
  });
  const ready = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    process.env.PATH = path;
    delete process.env.TEST_ACP_CANCELLED;
    delete process.env.TEST_ACP_PROMPTS;
    delete process.env.TEST_ACP_RELEASE;
    await rm(directory, { recursive: true, force: true });
  });
  await ready;
  const base = `http://127.0.0.1:${server.address().port}`;
  const chatEndpoint = `${base}/v1/chat/completions`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const chat = (body, options) => fetch(chatEndpoint, {
    method: 'POST', headers, body: JSON.stringify({ model: 'antigravity', ...body }), ...options,
  });
  const textMessages = (content) => [{ role: 'user', content }];
  const imageMessages = (url) => textMessages([
    { type: 'text', text: 'Inspect image' }, { type: 'image_url', image_url: { url } },
  ]);
  const frames = (body) => body.trim().split('\n\n').map((frame) => {
    assert.match(frame, /^data: /);
    const payload = frame.slice(6);
    return payload === '[DONE]' ? payload : JSON.parse(payload);
  });

  const promptCountFor = async (text) => (await readFile(promptLog, 'utf8')).trim().split('\n')
    .filter(Boolean).map(JSON.parse).filter((prompt) => prompt.some((part) => part.text === text)).length;
  async function waitFor(predicate) {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (await predicate()) return;
      await delay(10);
    }
    assert.fail('Expected condition was not reached.');
  }
  const outputText = (output) => output.filter((frame) => frame !== '[DONE]')
    .flatMap((frame) => frame.choices ?? []).map((choice) => choice.delta.content ?? '').join('');
  const logFor = (event, id) => records.find((record) => record.event === event && record.requestId === id);

  await t.test('health, authentication, and route boundaries', async () => {
    assert.deepEqual(await (await fetch(`${base}/healthz`)).json(), { status: 'ok' });
    assert.equal((await chat({ messages: textMessages('Plan') }, { headers: {} })).status, 401);
    assert.equal((await fetch(chatEndpoint)).status, 405);
    assert.equal((await fetch(`${base}/v1/agent/tasks`, { method: 'POST', headers })).status, 404);
    const badMethod = await fetch(`${base}/v1/models`, { method: 'POST', headers });
    assert.equal(badMethod.status, 405);
    assert.equal(badMethod.headers.get('allow'), 'GET');
  });

  await t.test('invalid, unsupported and oversized bodies', async () => {
    assert.equal((await chat({ messages: textMessages(' ') })).status, 400);
    assert.equal((await chat({ messages: textMessages('Plan'), stream: 'true' })).status, 400);
    assert.equal((await chat({}, { body: '{' })).status, 400);
    assert.equal((await chat({}, { headers: { Authorization: headers.Authorization } })).status, 415);
    const invalidUtf8 = await chat({}, { body: Uint8Array.of(0x22, 0xff, 0x22) });
    assert.equal(invalidUtf8.status, 400);
    assert.equal((await invalidUtf8.json()).error.code, 'invalid_json');
    // Check early rejection without racing an 8 MiB upload against the server closing its socket.
    const oversized = request(chatEndpoint, { method: 'POST', headers: { ...headers, 'Content-Length': 8 * 1024 * 1024 + 1 } });
    const received = once(oversized, 'response');
    oversized.flushHeaders();
    const [response] = await received;
    assert.equal(response.statusCode, 413);
    response.resume();
    await once(response, 'end');
  });

  await t.test('permission rejection and no cross-session text', async () => {
    const permission = await chat({ messages: textMessages('permission') });
    assert.equal((await permission.json()).choices[0].message.content, 'Permission rejected');
    const empty = await chat({ messages: textMessages('missing') });
    assert.equal(empty.status, 502);
    assert.equal((await empty.json()).error.code, 'empty_response');
  });

  await t.test('authentication required from ACP and partial SSE error', async () => {
    const auth = await chat({ messages: textMessages('auth') });
    assert.equal(auth.status, 502);
    assert.equal((await auth.json()).error.code, 'auth_required');
    const partial = frames(await (await chat({ messages: textMessages('partial failure'), stream: true })).text());
    assert.equal(outputText(partial), 'Partial');
    assert.equal(partial.at(-1).error.code, 'agent_error');
    assert.ok(!partial.includes('[DONE]'));
  });

  await t.test('model discovery and Chat Completions authentication and validation', async () => {
    const models = await fetch(`${base}/v1/models`, { headers });
    assert.deepEqual((await models.json()).data.map(({ id }) => id),
      ['fixture-base', 'fixture-other', 'fixture-base-high', 'fixture-base-low']);
    assert.equal((await fetch(`${base}/v1/models`)).status, 401);
    assert.equal((await chat({ messages: textMessages('Hello') }, { headers: {} })).status, 401);
    assert.equal((await chat({ messages: [] })).status, 400);
    assert.equal((await chat({ model: 'other', messages: textMessages('Hello') })).status, 404);
    assert.equal((await chat({ messages: textMessages('Hello'), tools: [] })).status, 400);
    assert.equal((await chat({ messages: textMessages('Hello'), stream_options: { include_usage: true } })).status, 400);
    for (const url of ['https://example.com/image.png', 'data:image/png;base64,???', 'data:image/png;base64,aW1hZ2U=', 'data:image/svg+xml;base64,aW1hZ2U=']) {
      const invalid = await chat({ messages: imageMessages(url) });
      assert.equal(invalid.status, 400);
      assert.equal((await invalid.json()).error.code, 'invalid_image');
    }
  });

  await t.test('Chat Completions selects advertised base, reasoning variant and legacy model', async () => {
    async function assertModel(model, text) {
      const response = await chat({ model, messages: textMessages('Selected model') });
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      assert.equal(result.model, model);
      assert.equal(result.choices[0].message.content, text);
    }
    await assertModel('fixture-other', 'fixture-other:high');
    await assertModel('fixture-base-low', 'fixture-base:low');
    process.env.TEST_ACP_MODEL_DRIFT = '1';
    try {
      const drifted = await chat({ model: 'fixture-base-low', messages: textMessages('Selected model') });
      assert.equal(drifted.status, 502);
      assert.equal((await drifted.json()).error.code, 'selection_failed');
    } finally {
      delete process.env.TEST_ACP_MODEL_DRIFT;
    }
    process.env.TEST_ACP_LEGACY = '1';
    try {
      await assertModel('fixture-base-low', 'fixture-base-low');
    } finally {
      delete process.env.TEST_ACP_LEGACY;
    }
  });

  await t.test('Chat Completions buffered text, history, image and usage', async () => {
    const response = await chat({ messages: textMessages('Hello') });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.match(result.id, /^chatcmpl-/);
    assert.equal(result.object, 'chat.completion');
    assert.deepEqual(result.choices[0].message, { role: 'assistant', content: 'One task' });
    assert.equal(result.choices[0].finish_reason, 'stop');
    const history = await chat({ messages: [
      { role: 'system', content: 'Be brief.' }, { role: 'user', content: 'First question' },
      { role: 'assistant', content: 'First reply' }, { role: 'user', content: 'Next question' },
    ] });
    assert.equal((await history.json()).choices[0].message.content, 'Context received');
    const image = await chat({ messages: imageMessages(`data:image/png;base64,${png}`) });
    const vision = await image.json();
    assert.equal(vision.choices[0].message.content, 'Image received');
    assert.deepEqual(vision.usage, { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });
  });

  await t.test('Chat Completions text and image SSE framing, finish reasons and usage', async () => {
    for (const messages of [textMessages('Hello'), imageMessages(`data:image/png;base64,${png}`)]) {
      const response = await chat({ messages, stream: true, stream_options: { include_usage: true } });
      assert.match(response.headers.get('content-type'), /^text\/event-stream/);
      const output = frames(await response.text());
      assert.equal(output.pop(), '[DONE]');
      assert.equal(output[0].choices[0].delta.role, 'assistant');
      assert.ok(output.every(({ object, id }) => object === 'chat.completion.chunk' && id === output[0].id));
      const withImage = Array.isArray(messages[0].content);
      assert.equal(output.flatMap(({ choices }) => choices.map(({ delta }) => delta.content ?? '')).join(''),
        withImage ? 'Image received' : 'One task');
      assert.equal(output.at(-2).choices[0].finish_reason, 'stop');
      assert.deepEqual(output.at(-1).choices, []);
      assert.equal(output.at(-1).usage?.total_tokens, withImage ? 5 : undefined);
    }
    const partial = frames(await (await chat({ messages: textMessages('partial'), stream: true })).text());
    assert.equal(partial.at(-2).choices[0].finish_reason, 'length');
    assert.equal(partial.at(-1), '[DONE]');
  });

  await t.test('Chat Completions reports unavailable ACP vision', async () => {
    process.env.TEST_ACP_NO_VISION = '1';
    try {
      const response = await chat({ messages: imageMessages(`data:image/png;base64,${png}`) });
      assert.equal(response.status, 502);
      assert.equal((await response.json()).error.code, 'image_unsupported');
    } finally {
      delete process.env.TEST_ACP_NO_VISION;
    }
  });

  await t.test('Chat Completions uses default mode for a direct summary', async () => {
    const response = await chat({
      messages: textMessages('Summarize this fictional decision: Alex owns the demo.'),
      stream: true,
    });
    assert.equal(response.status, 200);
    const output = frames(await response.text());
    assert.equal(output[1].choices[0].delta.content, 'Alex owns the demo.');
    assert.equal(output.at(-1), '[DONE]');
  });

  await t.test('refusal, output limit, and unexpected ACP exit complete the HTTP request', async () => {
    const refused = await chat({ messages: textMessages('refusal'), stream: true });
    const output = frames(await refused.text());
    assert.equal(output.at(-2).choices[0].finish_reason, 'content_filter');
    assert.equal(output.at(-1), '[DONE]');
    for (const [prompt, code] of [['output limit', 'output_limit'], ['exit before response', 'agent_exit']]) {
      const response = await chat({ messages: textMessages(prompt), stream: true });
      assert.equal(response.status, 502);
      assert.equal((await response.json()).error.code, code);
    }
  });

  await t.test('logs correlate redacted image payloads and streamed responses', async () => {
    const response = await chat({ messages: imageMessages(`data:image/png;base64,${png}`), stream: true });
    await response.text();
    const id = response.headers.get('x-request-id');
    const incoming = logFor('request', id);
    const outgoing = logFor('response', id);
    assert.equal(incoming.event, 'request');
    assert.equal(incoming.payload.messages[0].content[1].image_url.url, '[inline image omitted]');
    assert.equal(outgoing.event, 'response');
    assert.equal(outgoing.status, 200);
    assert.equal(outgoing.transport, 'sse');
    assert.equal(outgoing.body.text, 'Image received');
    assert.ok(outgoing.timings.firstTextMs >= outgoing.timings.acpSetupMs);
    assert.ok(outgoing.timings.promptToFirstTextMs >= 0);
    const rejected = await chat({ messages: textMessages(token), api_key: 'secret-value' });
    await rejected.text();
    const dump = JSON.stringify(records);
    assert.doesNotMatch(dump, new RegExp(token));
    assert.ok(!dump.includes(png) && !dump.includes('secret-value'));
  });

  await t.test('timeout, bounded FIFO queue, and disconnect cancellation', async () => {
    const messages = textMessages('wait');
    const waiting = await chat({ messages, stream: true });
    const timeout = await chat({ messages });
    assert.equal(timeout.status, 504);
    assert.equal((await timeout.json()).error.code, 'timeout');
    const output = frames(await waiting.text());
    assert.equal(output.at(-1).error.code, 'timeout');
    assert.equal(await promptCountFor('wait'), 1);
    await access(cancelMarker);
    await rm(cancelMarker);
    const controller = new AbortController();
    const streaming = await chat({ messages: textMessages('wait'), stream: true }, { signal: controller.signal });
    assert.equal(streaming.status, 200);
    const queued = chat({ messages: textMessages('Other task') });
    const activeRequestId = streaming.headers.get('x-request-id');
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (records.some((record) => record.event === 'queued' && record.activeRequestId === activeRequestId)) break;
      await delay(10);
    }
    assert.ok(records.some((record) => record.event === 'queued' && record.activeRequestId === activeRequestId));
    const overflow = await chat({ messages: textMessages('One more task') });
    assert.equal(overflow.status, 503);
    assert.equal((await overflow.json()).error.code, 'queue_full');
    controller.abort();
    const recovered = await queued;
    assert.equal(recovered.status, 200);
    assert.equal((await recovered.json()).choices[0].message.content, 'One task');
    await access(cancelMarker);
  });

  await t.test('overlap before the first token preserves authentication and validates each caller', async () => {
    const messages = textMessages('shared before text');
    const first = chat({ messages, stream: true });
    await waitFor(() => records.some((record) => record.event === 'acp_prompt' && record.joinCount === 0 &&
      logFor('request', record.requestId)?.payload.messages[0].content === messages[0].content));
    const denied = await chat({ messages }, { headers: { 'Content-Type': 'application/json' } });
    assert.equal(denied.status, 401);
    assert.equal((await chat({ messages, n: 2 })).status, 400);
    const reordered = [{ content: messages[0].content, role: 'user' }];
    const second = chat({ messages: reordered });
    const firstRequest = records.findLast((record) => record.event === 'acp_prompt');
    await waitFor(() => records.some((record) => record.event === 'joined' && record.sharedTurnId === firstRequest.sharedTurnId));
    await writeFile(releaseMarker, '');
    try {
      assert.equal(outputText(frames(await (await first).text())), 'after');
      assert.equal((await (await second).json()).choices[0].message.content, 'after');
      assert.equal(await promptCountFor('shared before text'), 1);
      assert.equal(records.filter((record) => record.event === 'joined' && record.sharedTurnId === firstRequest.sharedTurnId).length, 1);
    } finally {
      await rm(releaseMarker, { force: true });
    }
  });

  await t.test('retry after the last caller cancels starts a new ACP turn', async () => {
    await rm(cancelMarker, { force: true });
    const controller = new AbortController();
    const messages = textMessages('shared retry');
    const first = await chat({ messages, stream: true }, { signal: controller.signal });
    const id = first.headers.get('x-request-id');
    controller.abort();
    await waitFor(() => logFor('disconnected', id));
    const retry = await chat({ messages, stream: true });
    const retryId = retry.headers.get('x-request-id');
    await writeFile(releaseMarker, '');
    try {
      assert.equal(outputText(frames(await retry.text())), 'Before after');
      assert.equal(logFor('response', retryId).sharedTurnId, retryId);
      assert.equal(await promptCountFor('shared retry'), 2);
      await access(cancelMarker);
    } finally {
      await rm(releaseMarker, { force: true });
    }
  });

  await t.test('late joins, mixed response formats, independent cancellation and fresh sequential turns', async () => {
    await rm(cancelMarker, { force: true });
    const prompt = 'shared late';
    const messages = textMessages(prompt);
    const controller = new AbortController();
    const first = await chat({ messages, stream: true }, { signal: controller.signal });
    const firstId = first.headers.get('x-request-id');
    const late = await chat({ messages, stream: true, stream_options: { include_usage: true } });
    const lateId = late.headers.get('x-request-id');
    assert.notEqual(lateId, firstId);
    const buffered = chat({ messages });
    await waitFor(() => records.filter((record) => record.event === 'joined' && record.sharedTurnId === firstId).length === 2);
    controller.abort();
    await waitFor(() => logFor('disconnected', firstId));
    await writeFile(releaseMarker, '');
    try {
      const output = frames(await late.text());
      assert.equal(outputText(output), 'Before after');
      assert.equal(output.filter((entry) => entry === '[DONE]').length, 1);
      assert.deepEqual(output.at(-2).usage, { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });
      const result = await buffered;
      const body = await result.json();
      assert.equal(body.choices[0].message.content, 'Before after');
      assert.notEqual(body.id, output[0].id);
      assert.equal(logFor('response', lateId).joinCount, 2);
      assert.equal(await promptCountFor(prompt), 1);
      await assert.rejects(access(cancelMarker), { code: 'ENOENT' });
      const repeat = await chat({ messages });
      assert.equal(repeat.status, 200);
      assert.equal(await promptCountFor(prompt), 2);
    } finally {
      await rm(releaseMarker, { force: true });
    }
  });

  await t.test('duplicates can join a full queue and abandoned queued work is removed', async () => {
    const activeAbort = new AbortController();
    const active = await chat({ messages: textMessages('wait'), stream: true }, { signal: activeAbort.signal });
    const activeId = active.headers.get('x-request-id');
    const firstAbort = new AbortController();
    const secondAbort = new AbortController();
    const messages = textMessages('never dispatch');
    const queued = chat({ messages }, { signal: firstAbort.signal }).catch((error) => error);
    await waitFor(() => records.some((record) => record.event === 'queued' && record.activeRequestId === activeId));
    const duplicate = chat({ messages }, { signal: secondAbort.signal }).catch((error) => error);
    const overflow = await chat({ messages: textMessages('different queued input') });
    assert.equal(overflow.status, 503);
    await waitFor(() => records.some((record) => record.event === 'joined' && record.sharedTurnId ===
      records.find((entry) => entry.event === 'queued' && entry.activeRequestId === activeId)?.sharedTurnId));
    firstAbort.abort();
    secondAbort.abort();
    assert.equal((await queued).name, 'AbortError');
    assert.equal((await duplicate).name, 'AbortError');
    await waitFor(() => records.filter((record) => record.event === 'disconnected' && record.sharedTurnId ===
      records.find((entry) => entry.event === 'queued' && entry.activeRequestId === activeId)?.sharedTurnId).length === 2);
    const next = chat({ messages: textMessages('recovered position') });
    activeAbort.abort();
    assert.equal((await next).status, 200);
    assert.equal(await promptCountFor('never dispatch'), 0);
  });

  await t.test('subscriber and slow-reader limits leave the shared turn running', async () => {
    const messages = textMessages('shared limits');
    const stream = await chat({ messages, stream: true });
    const sharedId = stream.headers.get('x-request-id');
    const slow = chat({ messages, stream: true }, {
      headers: { ...headers, 'x-fixture-slow-reader': '1' },
    }).then((response) => response.text()).catch((error) => error);
    await waitFor(() => records.some((record) => record.event === 'slow_reader' && record.sharedTurnId === sharedId));
    assert.ok(await slow instanceof Error);
    const others = Array.from({ length: 7 }, () => chat({ messages }));
    await waitFor(() => records.filter((record) => record.event === 'joined' && record.sharedTurnId === sharedId).length === 8);
    const overflow = await chat({ messages });
    assert.equal(overflow.status, 503);
    assert.equal((await overflow.json()).error.code, 'too_many_chat_callers');
    await writeFile(releaseMarker, '');
    try {
      assert.ok((await Promise.all(others)).every((response) => response.status === 200));
      assert.equal(outputText(frames(await stream.text())), 'Before after');
      assert.equal(await promptCountFor('shared limits'), 1);
    } finally {
      await rm(releaseMarker, { force: true });
    }
  });

  await t.test('shared upstream failure preserves HTTP and SSE error formats', async () => {
    const messages = textMessages('shared error');
    const stream = await chat({ messages, stream: true });
    const id = stream.headers.get('x-request-id');
    const buffered = chat({ messages });
    await waitFor(() => records.some((record) => record.event === 'joined' && record.sharedTurnId === id));
    await writeFile(releaseMarker, '');
    try {
      const output = frames(await stream.text());
      assert.equal(outputText(output), 'Before after');
      assert.equal(output.at(-1).error.code, 'agent_error');
      const result = await buffered;
      assert.equal(result.status, 502);
      assert.equal((await result.json()).error.code, 'agent_error');
      assert.equal(await promptCountFor('shared error'), 1);
    } finally {
      await rm(releaseMarker, { force: true });
    }
  });

  await t.test('different models, message order and image bytes stay separate', async () => {
    async function assertSeparate(first, second) {
      const active = await chat({ ...first, stream: true });
      const id = active.headers.get('x-request-id');
      const other = chat(second);
      await waitFor(() => records.some((record) => record.event === 'queued' && record.activeRequestId === id));
      await writeFile(releaseMarker, '');
      try {
        assert.equal(outputText(frames(await active.text())), 'Before after');
        const result = await other;
        assert.equal(result.status, 200);
        await result.json();
        assert.notEqual(logFor('response', result.headers.get('x-request-id')).sharedTurnId, id);
      } finally {
        await rm(releaseMarker, { force: true });
      }
    }
    const text = textMessages('shared model');
    await assertSeparate({ messages: text }, { messages: text, model: 'fixture-other' });
    const ordered = ['shared order one', 'shared order two'].map((content) => ({ type: 'text', text: content }));
    await assertSeparate({ messages: textMessages(ordered) }, { messages: textMessages([...ordered].reverse()) });
    const changedBytes = Buffer.from(png, 'base64');
    changedBytes[changedBytes.length - 1] ^= 1;
    const picture = (data) => textMessages([
      { type: 'text', text: 'shared image' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${data}` } },
    ]);
    await assertSeparate({ messages: picture(png) }, { messages: picture(changedBytes.toString('base64')) });
  });

  await t.test('a second active slot serves chat while another stream is open', async () => {
    const parallel = createTaskServer({ token, timeoutMs: 2000, aliasModel: 'fixture-base-low' });
    const ready = once(parallel, 'listening');
    parallel.listen(0, '127.0.0.1');
    await ready;
    const base = `http://127.0.0.1:${parallel.address().port}/v1`;
    const controller = new AbortController();
    try {
      const waiting = await fetch(`${base}/chat/completions`, {
        method: 'POST', headers, signal: controller.signal, body: JSON.stringify({ model: 'antigravity', messages: textMessages('wait'), stream: true }),
      });
      assert.equal(waiting.status, 200);
      const response = await fetch(`${base}/chat/completions`, {
        method: 'POST', headers, signal: AbortSignal.timeout(1000),
        body: JSON.stringify({ model: 'antigravity', messages: textMessages('Selected model') }),
      });
      const result = await response.json();
      assert.equal(result.model, 'fixture-base-low');
      assert.equal(result.choices[0].message.content, 'fixture-base:low');
    } finally {
      controller.abort();
      const closed = once(parallel, 'close');
      parallel.close();
      parallel.closeAllConnections();
      await closed;
    }
  });

  await t.test('warm chat sessions are ready before a prompt and replenish after use', async () => {
    const logs = [];
    const warm = createTaskServer({ token, warmSessions: 1, log: (line) => logs.push(JSON.parse(line)) });
    const listening = once(warm, 'listening');
    warm.listen(0, '127.0.0.1');
    await listening;
    const base = `http://127.0.0.1:${warm.address().port}`;
    async function waitForSpare() {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const health = await (await fetch(`${base}/healthz`)).json();
        if (health.warmChatsReady === 1) return;
        await delay(20);
      }
      assert.fail('No warm ACP session became ready.');
    }
    try {
      for (const content of ['First chat', 'Second chat']) {
        await waitForSpare();
        const response = await fetch(`${base}/v1/chat/completions`, {
          method: 'POST', headers,
          body: JSON.stringify({ model: 'antigravity', messages: textMessages(content) }),
        });
        assert.equal(response.status, 200);
        assert.equal((await response.json()).choices[0].message.content, 'One task');
        const id = response.headers.get('x-request-id');
        assert.equal(logs.find((entry) => entry.requestId === id && entry.event === 'response').timings.warmSession, true);
      }
    } finally {
      const closed = once(warm, 'close');
      warm.close();
      warm.closeAllConnections();
      await closed;
    }
  });

  await t.test('shutdown reaches both streaming and buffered callers', async () => {
    const messages = textMessages('shared shutdown');
    const stream = await chat({ messages, stream: true });
    const id = stream.headers.get('x-request-id');
    const buffered = chat({ messages });
    await waitFor(() => records.some((record) => record.event === 'joined' && record.sharedTurnId === id));
    shutdown.abort();
    const output = frames(await stream.text());
    assert.equal(output.at(-1).error.code, 'shutting_down');
    const result = await buffered;
    assert.equal(result.status, 503);
    assert.equal((await result.json()).error.code, 'shutting_down');
    assert.equal(await promptCountFor('shared shutdown'), 1);
  });
});
