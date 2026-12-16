# agent-pi

> **Part of [t10](https://github.com/tactenai/t10)**, the self-hosted platform for AI agents that act for a whole team, each with the permissions of the person who asked. Start there to run everything in about five minutes, and star it if it helps.

A self-hosted, multi-user AI agent server in TypeScript: give it an `agent.json`, an OpenAI-compatible model and your MCP tools, and it serves durable, streaming agent sessions over one HTTP endpoint.

[![test](https://github.com/tactenai/agent-pi/actions/workflows/test.yml/badge.svg)](https://github.com/tactenai/agent-pi/actions/workflows/test.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
![TypeScript](https://img.shields.io/badge/TypeScript-Node%2024-3178c6.svg)

## Why agent-pi

- **Sessions survive crashes.** Sessions, turns and tool calls are committed to SQLite as they happen (via [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable)), so a restarted process resumes the work it was doing.
- **Many users, one server.** Every request carries a token (JWT, or static tokens for development); sessions, limits and tenants are per user.
- **Built for chat and voice.** Answers stream as SSE text deltas and as `speech` events, whole sentences ready for TTS. Callers can steer a running turn or interrupt it (barge-in).
- **Tools and skills on demand.** MCP servers and in-process tools are offered to the model only when the conversation needs them; sub-agents are just tools.
- **Configuration, not code.** An agent is a folder with `agent.json`, prompts and skills. When you need code, plugins hook every step: before the prompt, around each tool call, on the final answer.

agent-pi is part of [t10](https://github.com/tactenai/t10), a platform for running AI agents for a team, but it runs on its own.

## Quick start

You need Node 24.21+ and any OpenAI-compatible endpoint (OpenAI, vLLM, Ollama, a gateway).

```bash
git clone https://github.com/tactenai/agent-pi && cd agent-pi && npm ci
AUTH_KIND=static AGENT_TOKENS='{"dev-token":"dev"}' LLM_IDENTITY_HEADERS=none \
  LLM_BASE_URL=https://api.openai.com/v1 LLM_API_KEY=sk-... \
  FAST_MODEL_ID=gpt-4.1-mini SMART_MODEL_ID=gpt-4.1 npm start

# In another terminal: create a session, then ask it something
RPC=(-s localhost:9800/agent -H 'authorization: Bearer dev-token' -H 'content-type: application/json')
SID=$(curl "${RPC[@]}" -d '{"jsonrpc":"2.0","id":1,"method":"session.create","params":{}}' | sed 's/.*"sessionId":"\([^"]*\)".*/\1/')
curl "${RPC[@]}" -d '{"jsonrpc":"2.0","id":2,"method":"session.prompt","params":{"sessionId":"'$SID'","input":"Write a haiku about servers that never forget.","wait":true}}'
```

Add `-H 'accept: text/event-stream'` and drop `"wait"` to stream the answer as it's written. The [Protocol](#protocol) section has every method and event. A `.env` file in the repository root is read at startup and fills in variables the shell doesn't set.

Docker (build context is the repository root):

```bash
cp .env.example .env   # set the LLM_* values, and JWT_* for real tokens
docker compose -f apps/assistant/compose.yml up -d --build
curl localhost:9800/readyz
```

## What's inside

**agent-pi** is a reusable multi-user agent harness, and the apps built on it. It holds an agent's conversation state, durable execution, prompts, tool resolution and session lifecycle, for text and voice alike.

- **Streamable HTTP**: Implements the MCP 2025-06-18 transport shape with JSON-RPC methods, SSE responses, and resumable event streams.
- **JWT & Grant Verification**: Verifies ES256 identity tokens and delegated caller grants before running turns.
- **Steering and Barge-in**: `session.steer` joins in-flight work; `session.interrupt` cancels running turns and addresses new input.
- **Dynamic Skills & Tools**: Loads skill instructions and dynamically offers registered MCP tools on demand based on conversation context.
- **Delegation**: Sub-agents declared as tools, and the harness itself offered as an agent over MCP.
- **Voice Streaming Integration**: Generates `speech` events with speakable sentence chunks as they stream from the model.
- **Durable Persistence**: Sessions, turns, and tool calls are committed to an integrated SQLite database, allowing restarted instances to resume pending work.

## Layout

```
packages/agent-pi/     the harness: protocol, auth, durable wiring, MCP, skills machinery, events, plugin system
  src/index.ts           public API: runAgent, startAgent, definePlugin, Services, Container, ...
  src/main.ts            the shared runtime: runs the agent AGENT_CONFIG names, one agent per process
  src/plugins/library/   agent-pi/plugins: ready-made guardrails, shortcuts (answers without the model), clock, audit
  src/testing.ts         agent-pi/testing: the real harness with a scripted model, for app tests
apps/assistant/        one agent on the runtime: configuration only, no code of its own
  config/agent.json      agent name, models, profiles (personas), instructions, plugins, skills dir, MCP servers, limits
  prompts/ skills/ content/
  scripts/smoke.ts       smoke test against a real model gateway: npm run smoke
Dockerfile             one image holding every agent; AGENT_CONFIG picks the agent a container runs
```

A new agent is another `apps/<name>` with its own config, prompts, and skills. It runs on the shared runtime, or on its
own entry point if it has plugins of its own (see the [developer guide](docs/guides/developer-guide.md#create-an-app)).

## Running from source

Node 24.21+ runs the `.ts` sources directly (type stripping); there is no build step. Workspace packages resolve
through symlinks to their real paths, so type stripping applies to them. To publish `agent-pi` to a registry, add a
`tsc` build step that emits `.js` first, because Node does not strip types under `node_modules`.

## Building an app

```ts
// apps/my-app/src/main.ts
import { definePlugin, runAgent } from "agent-pi";

const orders = definePlugin({
	name: "orders",
	instructions: [{ name: "persona", render: ({ profile }) => `You are Max, the order desk (${profile.name}).` }],
	beforePrompt: async (turn) => {
		const match = /order (\d+) status/i.exec(turn.text);
		if (match) return { reply: await orderStatus(match[1]) }; // no model call; still in the transcript
		return undefined;
	},
	afterRun: (run) => crm.logInteraction(run.userId, run.text),
});

await runAgent({ config: new URL("../config/agent.json", import.meta.url), plugins: [orders] });
```

### Plugin reference

Everything is optional. Plugins run in the order given.

| Member | When | Can |
|---|---|---|
| `register(container)` | Before any service is built | Rebind or `decorate` core services (`Services.authenticator`, `storage`, `models`, `profiles`, `skills`, `log`, `mcpTransport`); bind your own |
| `setup(host)` | After everything is built, before listening and resuming runs | Read services; keep `host.session(id)` for background work (webhooks, schedulers) |
| `dispose()` | Shutdown, reverse order | Close clients |
| `instructions` | Every request | System prompt sections, after the configured ones and before the skill index |
| `tools` | Like MCP tools | In-process tools under server `<plugin>`: `alwaysOnTools: ["<plugin>:*"]`, skills, search, preload |
| `skills`, `mcpServers` | Startup | Added to the configured ones |
| `rpc` | `POST /agent` | Extra JSON-RPC methods; `ctx.session()` resolves the caller's own session |
| `authenticate` | Each request, after the credential is verified | Map roles, check entitlement, throw `AuthError` |
| `sessionCreated` / `sessionClosed` | Session lifecycle | Greet, seed state, open or close a CRM interaction |
| `beforePrompt` | Each input, before the model | `{ input }` rewrite, `{ activateTools }` route, `{ reply }` answer without the model, `{ reject }` refuse (422) |
| `beforeModelRequest` | Each model request | Messages for this request only (dynamic context); not stored |
| `afterModelResponse` | Each model response | Observe (metrics) |
| `onFinalAnswer` | A final answer | `{ continue }`: send the model a correction instead of ending (guardrail) |
| `beforeToolCall` / `afterToolCall` | Around each tool | Block, rewrite arguments, redact results |
| `afterRun` | A submission settled | Audit, analytics; background, never delays the answer |
| `mapEvent` | Each client event | Change, split, or drop events (pronunciation fixes, custom UI events) |

Writing to the conversation without the model (`session.history`, on every session context):

- `say(text)`: an assistant message, such as a greeting or a proactive notice. Clients receive it like a model answer (`text.delta`, `speech`, `message.end` with `source`), and the model sees it in later turns.
- `exchange(input, answer)`: a user turn and its answer; this is what a `{ reply }` decision writes.
- `record(type, data)`: an `app.record` entry for UIs, audits, and other plugins. The model never sees it.

While the session is idle these entries are appended in one commit. While it is busy they are queued and placed at
the next turn boundary, so they never land in the middle of a tool round.

`session.state` is the plugin's own durable per-session JSON. Model and tool hooks run inside durable tasks that
replay after a crash, so they get read-only state and `ctx.memo(name, compute)` for values that must not change on
replay.

Test plugins against the real harness with `agent-pi/testing` (`startTestAgent({ plugins })`, `rpc`, `rpcStream`, faux
model responses). See `apps/assistant/test`.

## Protocol

One endpoint, `/agent`. Every request needs `Authorization: Bearer <jwt>`.

| HTTP | Purpose |
|---|---|
| `POST /agent` | One JSON-RPC 2.0 request. `session.prompt`/`session.interrupt` stream SSE when `Accept` includes `text/event-stream`; the `Agent-Submission-Id` response header names the stream's submission (absent when a plugin answered). |
| `GET /agent` | The session's event stream (`Accept: text/event-stream`). Send `Last-Event-ID` to resume. |
| `DELETE /agent` | Close the session in `Agent-Session-Id`. |
| `GET /healthz`, `/readyz` | Probes, no auth. |

The session is named by the `Agent-Session-Id` header or `params.sessionId`.

| Method | Params | Result |
|---|---|---|
| `session.create` | `profile?`, `metadata?` | `{ sessionId, profile, createdAt }` |
| `session.list` | `archived?`, `limit?` (1-200), `cursor?` | `{ sessions, nextCursor? }`, most recently active first. Each has `lastActiveAt`, `busy`, and `archived` when set. Without `limit`, every session |
| `session.messages` | `limit?` (1-200, default 50), `cursor?` | `{ messages, nextCursor? }`, oldest first, the newest page first. A `user` line has `text`, `images?`, and `turnId?` and `requestId?` for the newest 200 inputs; an `assistant` line has `text`, `stopReason`, `error?`, `source?`; a `tool` line has `callId`, `name`, `isError`, with no result; a `task` line, what a background task told the session, has `kind` (`report` or `note`), `taskId`, `name`, `status?`, `text`; a `compaction` line marks a summary. Readable while archived |
| `session.update` | `title?`, `pinned?`, `archived?` | The session's info. `title` and `pinned` go in `metadata`. An archived session stays readable, doesn't count against `maxSessionsPerUser`, and refuses input with `session_archived` until restored. Archiving stops the current run and ends the session's background tasks |
| `session.tool` | `callId` | `{ request?, response? }`: the recorded assistant tool-call block and tool-result message, fetched on demand by the session owner. Readable while archived; 404 when no matching payload is recorded. A running call may have no response yet. These are recorded model messages, not HTTP wire payloads; middleware may transform arguments before execution |
| `session.get` | | `{ sessionId, profile, busy, parked, activeTools, usage, subagents, tasks, taskUsage }`: `taskUsage` is what background tasks spent, on top of `usage` |
| `session.prompt` | `input`, `requestId?`, `turnId?`, `whenBusy?` (`followUp`, `steer`, `reject`), `wait?`, `abortOnDisconnect?` | `{ turnId, submissionId, status, reason?, detail?, text? }`, or `{ turnId, status: "done", answeredBy, text, placement }` when a plugin answered (`placement: "queued"` when the session was busy) |
| `session.steer` | `input`, `requestId?`, `turnId?` | `{ turnId, submissionId, placement }` |
| `session.interrupt` | `input?`, `requestId?`, `turnId?`, `duringTools?` (`abort`, `steer`) | like `session.prompt`, or `{ aborted: true }` |
| `session.cancel` | `tasks?` (also end background tasks) | `{ aborted: true }` |
| `session.retry` | | `{ retried }`: runs tasks parked after repeated crashes again |
| `session.close` | | `{ closed: true }` |
| `skills.list` | | `{ skills }`: the caller's tenant's view, with `source` for a tenant's own skill |
| `skills.get` | `skill` | `{ skill }`: one skill as the caller's tenant sees it, with `body`, `keywords` and its file names |
| `skills.tools` | | `{ tools: [{ name, server, tool, description }] }`: the catalog the caller's tenant can use, for picking a skill's tools |
| *plugin methods* | as the plugin defines | as the plugin returns |

`input` is a string or pi-ai content blocks (`{type:"text",text}`, `{type:"image",data,mimeType}`). `requestId` makes a retried prompt idempotent.

`duringTools: "steer"` on `session.interrupt` lets running tools finish and joins the run instead of aborting them. An aborted tool is reported to the model as aborted even if it had already acted, so a client whose tools change things should send it: the model then knows what actually happened. Text being generated is aborted either way.

A **turn** is one user message and every model call it triggers (tool loops, retries). Send `turnId` (param, or the `X-Turn-ID` header; 1-128 of `A-Za-z0-9._:-`) to name it; otherwise agent-pi generates one when the call arrives and returns it as `turnId`. A retried `requestId` keeps its first turn. Plugins see it as `turn.turnId`, `run.turnId`, and `ctx.turnId`.

**Audit identity to the model gateway.** A model with `identityHeaders` sends who the call is for on every request: `"gateway"` means `X-Agent-Name` (the config's `agent`), `X-Session-ID` (the public session id), `X-Turn-ID`, `X-User-Id`, `X-User-Name` (the JWT `nameClaim`, default `name`; percent-encoded when not ASCII), and `X-Tenant-ID`, as `ai-gateway` expects, plus `X-Run-Token`, the run's delegated token, when the conversation has a grant whose tokens name `ai-gateway-llm`, so the gateway reads the tenant from a signed token rather than the header. Or name your own headers: `{ "agent": "X-Agent", "sessionId": "X-Session", "turnId": "X-Turn", "userId": "X-User", "userName": "X-Name", "tenantId": "X-Tenant", "runToken": "X-Token" }`. Only `openai-compatible` models support it, on any `api`.

**Tracing.** Send a W3C `traceparent` header with a prompt and its work joins your trace: an `agent.submission` span, with an `agent.model` span per model request and an `agent.tool` span per tool call under it. Without one, the input starts a trace of its own. Set `OTEL_EXPORTER_OTLP_ENDPOINT` (a URL such as `http://collector:4318`; `OTEL_SERVICE_NAME` defaults to `agent-pi`) to export them over OTLP/HTTP. A model with `identityHeaders` also passes its `agent.model` span to the gateway as `traceparent`. `agent.model` spans cover `openai-compatible` models only.

For downstream systems that need more than a field-to-name map (a header from a claim or from session metadata, a different value format, dropping one), bind a resolver in a plugin's `register()`. It runs on every model request and is merged over the model's `identityHeaders`: a string sets or replaces a header, `null` removes it.

```ts
definePlugin({
	name: "downstream",
	register: (container) =>
		container.value(Services.identityHeaders, (call) => ({
			"X-Account": call.userId,
			"X-Workspace": String(call.metadata?.workspace ?? ""),   // session.create metadata; "" sends nothing
			"X-User-Name": null,                                      // drop what the config sent
		})),
});
```

`call` has `sessionId`, `turnId`, `userId`, `userName`, `tenantId`, `metadata`, and `principal` (with its claims; absent for work resumed after a restart until the user calls again).

Events arrive as `{"jsonrpc":"2.0","method":"session/event","params":{ sessionId, eventId, type, ... }}`:

| `type` | Fields | Use |
|---|---|---|
| `snapshot` | `busy`, `activeTools`, `inbox`, `tasks` | State when a GET stream starts without a resumable id |
| `run.started` / `run.finished` | `submissionIds` | |
| `text.delta` | `text` | Chat UI |
| `speech` | `text`, `index` | TTS: a complete, markdown-free sentence |
| `thinking.delta` | `text` | Only when the profile sets `thinkingEvents` |
| `message.end` | `text`, `stopReason`, `error?`, `source?` | `source`: the plugin that wrote it without the model |
| `tool.started` / `tool.finished` | `callId`, `name`, `isError` | Play a filler phrase; show progress |
| `tools.active` | `names` | The offered tool set changed |
| `task.updated` | `taskId`, `name`, `status` | A background task started or changed status |
| `inbox` | `items` | Queued steers and follow-ups |
| `submission` | `submissionId`, `status`, `reason?`, `detail?` | |
| `retry`, `compaction`, `error` | | |

### Voice client flow

```ts
const headers = { authorization: `Bearer ${jwt}`, "content-type": "application/json" };
const call = (method: string, params: object, accept = "application/json") =>
	fetch("https://agent/agent", { method: "POST", headers: { ...headers, accept }, body: JSON.stringify({ jsonrpc: "2.0", id: crypto.randomUUID(), method, params }) });

const { result } = await (await call("session.create", { profile: "voice" })).json();
const sessionId = result.sessionId;

// A user turn: speak each `speech` event as it arrives.
const response = await call("session.prompt", { sessionId, input: transcript }, "application/json, text/event-stream");
// ...parse SSE; on params.type === "speech" -> tts.enqueue(params.text)

// The user talks over the agent: stop playback, then
await call("session.interrupt", { sessionId, input: newTranscript }, "application/json, text/event-stream");

// The user adds a constraint while tools run ("use the EU account"):
await call("session.steer", { sessionId, input: "Use the EU account" });
```

If the connection drops mid-run, the run continues; reconnect with `GET /agent` and `Last-Event-ID` to receive what was missed.

## Configuration

Each agent owns its config file (`apps/assistant/config/agent.json`), with `${VAR}` and `${VAR:-default}` substituted from the environment (and `.env`). Relative paths resolve against the config file. `AGENT_CONFIG` names the file; the shared runtime requires it. `agent` is the required name of the agent, and `plugins` lists what it runs, such as `{ "use": "clock", "options": { "timeZone": "UTC" } }`.

- `auth`: `{ kind: "jwt", algorithms, jwksUrl | publicKeyFiles | hmacSecret, issuer, audience, requiredScopes, userClaim, nameClaim, tenantClaim, maxTokenAgeSec }` or `{ kind: "static", tokens: "{\"token\":\"user\"}" }`.
- `models`: named models. `openai-compatible` models of one gateway share a `providerId`; `anthropic` and `openai` read their usual API key env vars. An `openai-compatible` model with `"api": "anthropic-messages"` calls the same gateway's Anthropic Messages route, for Claude with signed thinking and prompt caching intact (see the developer guide's "Claude through a gateway").
- `profiles`: per session kind (the persona a client picks at `session.create`): `model`, `thinkingLevel`, `instructionsFile`, `alwaysOnTools` (patterns), `maxActiveTools`, `preload { maxTools, minScore }`, `speech`, `thinkingEvents`, `expert { model, thinkingLevel }`.
- `instructions`: system prompt sections, one file each.
- `skillsDir`: skills (below).
- `mcpServers`: see below.
- `limits`: `maxSessionsPerUser`, `maxConcurrentRunsPerUser`, `maxConcurrentRuns`, `maxInputChars`, `maxBodyBytes`.
- `http`: `path`, `allowedOrigins` (browser origins; others are refused), `keepAliveMs`.
- `durable`: `stream { timeoutMs, cacheRetention }`, `compaction`, `retry`.

Models and profiles can also come from code: bind `Services.models` or `Services.profiles` in a plugin's `register()`.

### MCP servers

```json
"mcpServers": [
	{ "name": "crm", "transport": "http", "url": "http://crm-mcp:7002/mcp", "auth": "grant", "headers": { "x-api-key": "${CRM_SERVICE_KEY}" } },
	{ "name": "search", "transport": "stdio", "command": "npx", "args": ["-y", "some-mcp-server"], "exclude": ["admin_*"] }
]
```

Tools are offered as `<prefix><tool>` (default prefix `<name>_`; `"prefix": ""` for bare names). `auth: "grant"` calls the server with a short token minted from the conversation's agent grant, over a connection of that grant's own; `headers` are then used only to list tools, and the config needs a `grants` section. The user's token never reaches the server. `include`/`exclude` filter tools by glob. An empty `url` turns a server off. Servers connect in the background with backoff and re-list on `tools/list_changed`; `/readyz` reports each server's state.

### Skills

`skills/<name>/SKILL.md` (may reference other files in its directory) or `skills/<name>.md`:

```markdown
---
name: customer-visit
description: Use when the user prepares a customer visit.
tools: [crm:get_account, "crm:list_*", calendar:*]
keywords: [visit, meeting, 拜访]
---
Instructions...
```

The prompt lists only names and descriptions. `load_skill` returns the instructions and activates the tools matching `tools` (`[server:]glob`); tools that match a loaded skill later (a server that connects late or re-lists) are activated at the session's next input. `keywords` let preloading activate those tools before the model's first response.

A skill has no workflow of its own. Skills used to carry a `flow.json` that `load_skill` could run before the model, extracting values with regular expressions and calling tools; it was removed because the model makes those calls better, and tenant admins shouldn't have to write regular expressions. A `flow.json` left in a skill folder is ignored, and the model makes every tool call itself.

With `tenantSkills.url` (`AGENT_CONTROL_URL` in the bundled apps) and `grants`, each tenant also sees its own published skills, read from `t10-agent-control` as this runtime's service account when a turn needs them and kept 10 seconds, or until its change feed names the tenant. A session created with `metadata.skillDraft` is a skill editor's test: its turns use the owner's draft of that skill. Each turn pins the skills it started with, and a custom skill's reference files are read from memory with `load_skill` and `file`. The skill index, `load_skill`, preloading and `skills.list` all use the session's tenant's view. Only a copy of the last answer is written to disk, as below. A record of any other kind than `custom`, and a `flow` a version was stored with, are ignored. See `t10-agent-control/docs/tenant-skills.md`.

## A tenant's customization

With `tenantConfig.url` and `grants`, each tenant's customization of this agent is read from `t10-agent-control` (`GET /v1/runtime/config`, by tenant and the session owner as principal) as skills are, kept 10 seconds or until the change feed names the tenant, and pinned with the skills for each turn; a child session uses its parent's. When control can't be reached, the last good copy stays with no time limit. Skills, customization and connectors each keep that copy in `control/` beside the SQLite store, so a replica that restarts while control is down starts from it; with a memory store, or no copy, it runs the agent as shipped. Past 15 minutes without an answer, each failed read logs `control.feed_stale` at error level (t10-agent-control's `docs/design.md`, "Reading control").

- **Instructions.** The tenant's text goes at the instruction marked `"slot": true`, which has no file, or after the agent's own instructions when there's none, under an `<organization>` heading that says the instructions above it win. A profile with `speech` gets the short call text instead.
- **Tools.** A tenant's lists name a tool by its owner, `owner:tool`, as the tool gateway does: the module in a tool's `_meta["t10/module"]`, else its server or connector. Plugins' in-process tools and sub-agents have no owner and are never cut. A session's offered tools, `alwaysOnTools`, preloading, `search_tools` and `load_skill` leave out what the turn's version turns off, and a call to such a tool is refused. A tool turned off after a session offered it is withdrawn at that session's next turn; turned back on, it's offered again once a skill or search turns it on. `tenantConfig.keepTools` are tools no tenant turns off. The gateway enforces the lists too, so this is the working boundary, not the security one.
- **Skills.** Skills the version turns off leave the index, `load_skill`, preloading, `skills.list` and `skills.get`.
- **Model.** A new session on a profile without `speech` uses the tenant's model entry, when this agent has it, in place of its profile's, and keeps it.
- **Test chats.** A session created with `metadata.configDraft: true` uses its owner's draft, read fresh each turn.

`GET /v1/runtime` then reports `tenant_config` in `capabilities`, and every runtime reports its model entries in `models`. `skills.tools` gives each tool's `owner`. See `t10-agent-control/docs/tenant-agents.md`.

## Extending auth

```ts
const entitlement = definePlugin({
	name: "entitlement",
	authenticate: async (principal) => {
		if (await isSuspended(principal.userId)) throw new AuthError(403, "suspended", "account suspended");
		return { ...principal, scopes: [...principal.scopes, ...(await rolesOf(principal.userId))] };
	},
});
```

To replace the scheme entirely, bind `Services.authenticator` in `register()`.

## Scaling

One process runs one agent and holds one SQLite storage: a second process on the same file is refused at startup, as is a different agent. To scale out, run replicas with distinct `AGENT_INSTANCE_ID`s and their own volumes. Session ids are `<agent>.<replica>.<n>`; a process that receives another's id answers 421 with `Agent-Instance`, so route by everything before the last dot (sticky routing). Storage from before agents had names keeps accepting its old `<replica>.<n>` ids.

## Development

```bash
npm run check   # tsc
npm test        # vitest over packages/* and apps/*: faux model, in-memory MCP, no network
```

### Progress feedback

Streaming clients receive a `progress` event when execution starts, without waiting for a model response.
It carries `submissionIds`, `phase` (`working`, `waiting`, `retrying`, or `finished`), and `text`.
Render it in a replaceable status area, separate from answer text. A quiet run gets a waiting notice after
12 seconds without text or tool activity; identical notices are suppressed. Retry events update the status.
Clear the status on `finished` or a terminal submission event. Reconnecting clients get the latest status in
`snapshot.progress`; existing event IDs also support replay. Progress does not enter model history or TTS.
A queued request is not described as working until execution starts. Clients can show an immediate local
pending indicator while admission is in progress.

Set `progressModel` to a configured model name for concurrent LLM-generated acknowledgements (the assistant uses `fast`). Generated acknowledgements have a five-second timeout, never enter history, and are discarded if answer text has begun. Generated mode suppresses canned status sentences; without this option, feedback uses generic execution events. Plugins can
customize or suppress `progress` using `mapEvent`. Clients must opt into rendering the new event; no frontend
is bundled here. JSON-only callers continue to receive their normal result, or can use `wait: false` with the
GET event stream.

To measure feedback latency independently of model time to first token:

```bash
npx vitest run packages/agent-pi/test/progress.test.ts --silent=false
```

The test streams real HTTP responses against a scripted model with a 600 ms delay, comparing progress hidden
and visible. It reports first readable feedback, first answer text, and model-start time. This measures local
transport behavior; it is not a production model benchmark. The generic-mode benchmark adds no model request. LLM-generated acknowledgements add one separate inference request and do not make the main model generate its first answer token sooner.

Progress architecture, lifecycle, client integration, and measurement limits: [docs/progress.md](docs/progress.md).

## Contact

Questions, feedback or commercial enquiries: [hi@tacten.ai](mailto:hi@tacten.ai).

## License

Apache License 2.0. See [LICENSE](LICENSE).
