# Antigravity ACP to OpenAI-Compatible API Bridge

A local Node.js bridge that translates a subset of the OpenAI Chat Completions API into Agent Client Protocol (ACP) calls to Google's Antigravity CLI. It includes Custom / cURL presets for Natively and works with other clients that accept an OpenAI-compatible base URL.

The bridge launches the installed `agy acp` executable through the ACP TypeScript SDK. Antigravity manages sign-in, model availability, and agent execution. The bridge has its own local bearer token. [Antigravity CLI ACP documentation](https://antigravity.google/docs/cli/acp/) · [ACP TypeScript SDK](https://agentclientprotocol.com/libraries/typescript)

## Quick start

Run these commands from the project directory in a POSIX-compatible shell. You need Node.js 22 or later, pnpm, and an Antigravity CLI with `agy acp` on your `PATH`. If needed, sign in through the CLI before starting the bridge. [Antigravity CLI setup](https://antigravity.google/docs/cli/acp/#quick-start)

```sh
pnpm install --frozen-lockfile
agy acp --help
node antigravity-task.mjs --check
```

Generate a private local token with the first command, then substitute it in the second command. Keep the same token for your client.

```sh
node -p "require('node:crypto').randomBytes(32).toString('hex')"
export ACP_TASK_TOKEN='paste-your-generated-token-here'
pnpm start
```

The server listens on `127.0.0.1:8787`. In a second terminal, export the same token and try:

```sh
curl -fsS http://127.0.0.1:8787/healthz

curl -fsS http://127.0.0.1:8787/v1/models \
  -H "Authorization: Bearer $ACP_TASK_TOKEN"

curl -fsSN http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer $ACP_TASK_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"model":"antigravity","stream":true,"messages":[{"role":"user","content":"Summarize this fictional decision in one sentence: Alex owns the demo."}]}'
```

For an OpenAI-compatible client, set the base URL to `http://127.0.0.1:8787/v1` and use `ACP_TASK_TOKEN` as the API key. Start with the `antigravity` alias or pass an exact ID returned by `GET /v1/models`.

## Architecture

```mermaid
flowchart TD
    Client["Natively or another OpenAI-compatible client"]
    Client --> HTTP["HTTP bridge on 127.0.0.1"]
    HTTP -->|"GET /healthz"| Health["Return health and warm-session count"]
    HTTP -->|"Unknown route or wrong method"| BadRequest["Return HTTP 4xx"]
    HTTP -->|"Model or chat request"| Auth{"Valid local bearer token?"}
    Auth -->|"No"| Unauthorized["Return HTTP 401"]

    Auth -->|"GET /v1/models"| Cache{"Model catalog cached?"}
    Cache -->|"Yes"| Models["Return the model list as JSON"]
    Cache -->|"No"| Queue["Wait for an ACP slot"]

    Auth -->|"POST /v1/chat/completions"| Validate["Validate request fields, messages, and images"]
    Validate -->|"Invalid request"| BadRequest
    Validate -->|"Valid request"| Match{"Identical chat turn in progress?"}
    Match -->|"Yes: join the existing turn"| Output["Deliver output per caller<br/>SSE stream or buffered JSON"]
    Match -->|"No"| Queue
    Queue -->|"Queue full"| Busy["Return HTTP 503"]
    Queue -->|"Model discovery"| Discovery["Open a fresh discovery session"]
    Queue -->|"Chat"| Session["Use a warm session or start a fresh one"]

    Discovery --> ACP["Official agy acp process<br/>JSON-RPC over stdio via ACP SDK"]
    Session -->|"Prompt with text or images"| ACP
    ACP -->|"Advertised models"| Models
    ACP -->|"Agent text, completion, or error"| Output
```

- **Admission and routing.** Health checks run locally. Model discovery uses a 30-second cache. Chat turns and uncached model queries share the bounded execution queue.
- **Request sharing.** An overlapping request with the same effective model and exact messages joins the queued or running turn. A late streaming caller gets the text generated so far, then follows the live stream. The last disconnect cancels the ACP work. A repeat after completion starts a fresh turn.
- **Execution and responses.** Each warm session serves one turn and is replaced. ACP updates become OpenAI-compatible SSE chunks or one buffered JSON response. Errors before streaming starts use HTTP status codes. Errors after streaming starts use an SSE error frame.

The standalone task CLI uses the same ACP SDK path directly and runs tasks in plan mode.

## Natively setup

Open **Settings → AI Providers → Custom / cURL** and choose a preset:

| Preset | Use it for |
| --- | --- |
| [Buffered](natively-antigravity-buffered.curl.txt) | A single provider that handles both live answers and one-shot actions such as structured generation. The answer appears once complete. |
| [Streaming](natively-antigravity.curl.txt) | Live answers when the calls using this preset expect SSE. |

Replace `YOUR_ACP_TASK_TOKEN` with your local token and keep `{{SYSTEM_PROMPT}}` and `{{TEXT}}` in the saved request. Leave **Response Path** blank for structured actions so Natively can preserve the model's JSON text. The model comes from the saved request body.

The presets include a fallback GIST instruction for spoken answers over about 40 words. Natively renders the chip when the model returns a final `[[GIST]]` line. If a one-shot action reports an invalid JSON response beginning with `data:`, use the buffered preset. Natively 3.3.1's custom streaming path sends the first attached screenshot when several are supplied. [Natively custom-provider code](https://github.com/Natively-AI-assistant/natively-cluely-ai-assistant/blob/main/electron/LLMHelper.ts#L14511-L14609)

## API compatibility

| Endpoint | Behavior |
| --- | --- |
| `GET /healthz` | Unauthenticated HTTP health check. Includes `warmChatsReady` when prewarming is enabled. |
| `GET /v1/models` | Authenticated model and reasoning-variant catalog from the installed CLI. |
| `POST /v1/chat/completions` | Authenticated text and image chat with one output choice. |

- Chat accepts `model`, `messages`, `stream`, `n: 1`, and `stream_options.include_usage`. Requests support up to 8 MiB. Message history is passed to the agent as labeled context in a single turn.
- User messages can include text parts and inline `image_url` data URLs for PNG, JPEG, WebP, and GIF. Image input depends on the CLI's advertised vision capability. Image URLs must contain the bytes.
- Buffered replies use `choices[0].message.content`. Successful streams emit `chat.completion.chunk` events and terminate with `[DONE]`. Token counts are available when ACP reports them.
- Function calling, remote image fetching, sampling controls, schema-enforced outputs, audio, and the OpenAI Responses API are outside the supported subset.

## Configuration and diagnostics

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `ACP_TASK_TOKEN` | Required | Bearer token for the API routes. Use at least 32 letters, digits, underscores, or hyphens. |
| `ACP_TASK_PORT` | `8787` | HTTP port on IPv4 loopback. |
| `ACP_DEFAULT_MODEL` | CLI default | Model ID used for the `antigravity` alias. Explicit model IDs take precedence. |
| `ACP_MAX_ACTIVE` | `2` | Maximum concurrent ACP operations. Accepts 1 through 4. |
| `ACP_WARM_SESSIONS` | Same as `ACP_MAX_ACTIVE` | Number of spare chat sessions. Use `0` to disable the pool. |
| `ACP_LOG_PAYLOADS` | Off | Set to `1` to log requests, responses, and timing as JSON lines. |

By default, the bridge queues up to two additional independent operations and applies a three-minute deadline including queue time. Up to eight callers can share a turn. A full queue returns `503 queue_full`. An additional caller joining a turn at capacity receives `503 too_many_chat_callers`.

To debug, run `ACP_LOG_PAYLOADS=1 pnpm start`. Match the HTTP `X-Request-Id` against log records. `sharedTurnId` correlates duplicates. `queueMs`, `acpSetupMs`, and `promptToFirstTextMs` separate local wait from agent response time. Payload logs can contain prompt and answer text. The bridge omits bearer headers and inline image bytes from its logs.

The HTTP server binds only to loopback. The CLI runs with its sandbox enabled, and the bridge declines ACP permission requests. Prompts and screenshots sent to ACP are processed under the CLI's Antigravity settings. Google's terms permit supported ACP clients and restrict using the Antigravity harness as a raw model proxy or inference backend. [Google Antigravity Terms §6](https://antigravity.google/terms/)

Keep the tracked cURL templates set to `YOUR_ACP_TASK_TOKEN`. Paste the real token into your client settings or save a separate `*.local.curl.txt` copy. Git ignores local copies, environment files, key files, and diagnostic logs. Use synthetic payloads when sharing logs or issue reports.

## Development

Run the test suite with `pnpm test`. It uses the real ACP SDK and a simulated CLI process, so it can test HTTP, streaming, cancellation, and session behavior without an Antigravity account.

The HTTP server and request coordination are in [server.mjs](server.mjs). [openai.mjs](openai.mjs) handles the request and response formats. [acp.mjs](acp.mjs) handles CLI sessions, and [chat-pool.mjs](chat-pool.mjs) prepares warm sessions. For a standalone plan-mode task using a local text file:

```sh
node antigravity-task.mjs --task 'Draft a follow-up plan.' --context /path/to/meeting.md
```

When reporting an issue, include the bridge and CLI versions, the request mode (buffered or streaming), and a minimal synthetic example. For concurrency issues, include the request ID and timing fields with private data removed.

## License

The bridge is licensed under the [MIT License](LICENSE). The ACP TypeScript SDK is licensed under [Apache 2.0](https://github.com/agentclientprotocol/typescript-sdk/blob/main/LICENSE).
