import { randomUUID } from 'node:crypto';

export const chatPath = '/v1/chat/completions';
export const model = 'antigravity';

export class ChatRequestError extends Error {
  constructor(message, code = 'invalid_request') {
    super(message);
    this.code = code;
    this.status = 400;
  }
}

const supportedFields = new Set(['model', 'messages', 'stream', 'n', 'stream_options']);
const messageRoles = new Set(['system', 'developer', 'user', 'assistant']);
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

function imageMime(bytes) {
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  const header = bytes.subarray(0, 12).toString('latin1');
  if (header.startsWith('RIFF') && header.endsWith('WEBP')) return 'image/webp';
  if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) return 'image/gif';
}

function imageBlock(image) {
  if (typeof image?.url !== 'string' ||
      (image.detail !== undefined && !['auto', 'low', 'high', 'original'].includes(image.detail))) {
    throw new ChatRequestError('Provide an image_url object with a valid URL and optional detail.');
  }
  const [header, data, extra] = image.url.split(',', 3);
  const mimeType = /^data:(image\/[a-z]+);base64$/.exec(header)?.[1];
  const bytes = Buffer.from(data ?? '', 'base64');
  if (!imageTypes.has(mimeType) || !data || extra !== undefined ||
      bytes.toString('base64') !== data || imageMime(bytes) !== mimeType) {
    throw new ChatRequestError('Use a base64 data URL for a PNG, JPEG, WebP, or GIF image.', 'invalid_image');
  }
  return { type: 'image', mimeType, data };
}

export function parseChat(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      !Array.isArray(body.messages) || body.messages.length === 0 ||
      !body.messages.some((message) => message?.role === 'user') ||
      (body.stream !== undefined && typeof body.stream !== 'boolean')) {
    throw new ChatRequestError('Provide messages including a user message and an optional stream boolean.');
  }
  const unsupported = Object.keys(body).find((key) => !supportedFields.has(key));
  if (unsupported || (body.n !== undefined && body.n !== 1)) {
    throw new ChatRequestError(`Unsupported Chat Completions parameter: ${unsupported ?? 'n (only 1 is supported)'}.`, 'unsupported_parameter');
  }
  if (typeof body.model !== 'string' || !body.model) throw new ChatRequestError('Provide a model name.');
  if (body.stream_options !== undefined &&
      (!body.stream || !body.stream_options || typeof body.stream_options !== 'object' ||
       Array.isArray(body.stream_options) || Object.keys(body.stream_options).some((key) => key !== 'include_usage') ||
       (body.stream_options.include_usage !== undefined && typeof body.stream_options.include_usage !== 'boolean'))) {
    throw new ChatRequestError('stream_options supports only include_usage and requires stream: true.');
  }

  const prompt = [];
  let hasContent = false;
  for (const message of body.messages) {
    if (!messageRoles.has(message?.role)) throw new ChatRequestError('Unsupported message role.');
    const parts = typeof message.content === 'string'
      ? [{ type: 'text', text: message.content }]
      : message.content;
    if (!Array.isArray(parts) || parts.length === 0) throw new ChatRequestError('Provide message content.');
    if (body.messages.length > 1) prompt.push({ type: 'text', text: `Conversation message from ${message.role}:` });
    for (const part of parts) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        prompt.push({ type: 'text', text: part.text });
        hasContent ||= Boolean(part.text.trim());
      } else if (part?.type === 'image_url' && message.role === 'user') {
        prompt.push(imageBlock(part.image_url));
        hasContent = true;
      } else {
        throw new ChatRequestError('Use text parts or image_url parts in user messages.');
      }
    }
  }
  if (!hasContent) throw new ChatRequestError('Provide nonempty content.');
  return { model: body.model, prompt, stream: body.stream, includeUsage: body.stream_options?.include_usage };
}

export function modelList(ids) {
  return { object: 'list', data: ids.map((id) => ({ id, object: 'model', created: 0, owned_by: 'antigravity' })) };
}

export function chatResponse(response, includeUsage, model) {
  const metadata = { id: `chatcmpl-${randomUUID()}`, created: Math.floor(Date.now() / 1000), model };
  let started = false;

  function writeChunk(choices, usage = null) {
    const body = { ...metadata, object: 'chat.completion.chunk', choices };
    if (includeUsage) body.usage = usage;
    response.write(`data: ${JSON.stringify(body)}\n\n`);
  }

  function start() {
    if (started) return;
    started = true;
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' });
    writeChunk([{ index: 0, delta: { role: 'assistant' }, finish_reason: null, logprobs: null }]);
  }

  return {
    write(text) {
      start();
      writeChunk([{ index: 0, delta: { content: text }, finish_reason: null, logprobs: null }]);
    },
    complete(result, stream) {
      const finishReason = result.stopReason === 'end_turn' ? 'stop'
        : result.stopReason === 'refusal' ? 'content_filter' : 'length';
      const usage = result.usage && {
        prompt_tokens: result.usage.inputTokens,
        completion_tokens: result.usage.outputTokens,
        total_tokens: result.usage.totalTokens,
      };
      if (!stream) {
        return {
          ...metadata,
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: result.text }, finish_reason: finishReason, logprobs: null }],
          ...(usage ? { usage } : {}),
        };
      }
      start();
      writeChunk([{ index: 0, delta: {}, finish_reason: finishReason, logprobs: null }]);
      if (includeUsage) writeChunk([], usage ?? null);
      response.end('data: [DONE]\n\n');
    },
  };
}
