import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ownerKey, type Principal } from "../auth/authenticator.ts";
import type { ExposedToolConfig } from "../config.ts";
import { AppError, RPC } from "../errors.ts";
import { HOPS_META, TURN_META, validTurnId } from "../identity.ts";
import { discovery, handshakeVersion, type McpId, type McpMessage, readMessage, resultFor, unknownMethod } from "../mcp/message.ts";
import type { AgentService, TaskOutcome } from "../service.ts";
import type { Logger } from "../util/log.ts";
import { validTraceparent } from "../util/tracing.ts";
import { SseStream } from "./sse.ts";
import { readBody, rpcError, toAppError, TRACE_HEADER, writeJson } from "./streamable-http.ts";

const MCP_SESSION_HEADER = "mcp-session-id";

/** Agents along a chain of calls, the first call being 1. It stops accidental cycles; a client sets its own count. */
const MAX_HOPS = 2;

const TASK_SCHEMA = {
	type: "object",
	properties: {
		task: { type: "string", description: "The whole task, with every fact needed to do it. The agent cannot see your conversation." },
	},
	required: ["task"],
};

export type McpEndpointOptions = {
	readonly agent: string;
	readonly tools: readonly ExposedToolConfig[];
	readonly service: AgentService;
	readonly log: Logger;
	readonly keepAliveMs: number;
	readonly maxBodyBytes: number;
};

/**
 * This agent as an MCP server over Streamable HTTP: the tools the config declares, each a one-shot task. Stateless, so
 * any replica can serve a call. A client of the current version cancels by closing its request. One of an older version
 * sends the cancel on its own POST and names a request id, and every client numbers its requests from 1, so `initialize`
 * hands those an `Mcp-Session-Id`, which stores nothing and tells whose call a cancel means.
 */
export class McpEndpoint {
	readonly #options: McpEndpointOptions;
	readonly #calls = new Map<string, AbortController>();

	constructor(options: McpEndpointOptions) {
		this.#options = options;
	}

	async handle(req: IncomingMessage, res: ServerResponse, principal: Principal): Promise<void> {
		if (req.method !== "POST") {
			res.writeHead(405, { allow: "POST" }).end();
			return;
		}
		if (!(req.headers["content-type"] ?? "").includes("application/json")) {
			writeJson(res, 415, { error: "expected application/json" });
			return;
		}
		let raw: string;
		try {
			raw = await readBody(req, this.#options.maxBodyBytes);
		} catch (error) {
			const rpc = error instanceof AppError ? error : new AppError("parse_error", 400, RPC.parseError, "invalid JSON");
			writeJson(res, rpc.status, rpcError(null, rpc));
			return;
		}
		const read = readMessage(raw, req.headers);
		if ("refusal" in read) {
			writeJson(res, read.refusal.status, read.refusal.body);
			return;
		}
		const request = read.message;
		const { id, current } = request;
		if (id === undefined) {
			if (request.method === "notifications/cancelled" && !current) this.#calls.get(callKey(req, principal, request.params.requestId))?.abort();
			res.writeHead(202).end();
			return;
		}
		const reply = (result: object, headers?: Record<string, string>) => writeJson(res, 200, { jsonrpc: "2.0", id, result }, headers);
		const info = { name: this.#options.agent, version: "0.1.0" };
		const capabilities = { tools: {} };
		if (request.method === "tools/list") {
			const tools = this.#options.tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: TASK_SCHEMA }));
			return reply(resultFor(request, { tools }, "private"));
		}
		if (request.method === "tools/call") return this.#call(req, res, principal, request, id);
		if (current && request.method === "server/discover") return reply(resultFor(request, { ...discovery(info), capabilities }, "private"));
		if (!current && request.method === "ping") return reply({});
		if (!current && request.method === "initialize") {
			return reply(
				{ protocolVersion: handshakeVersion(request.params.protocolVersion), capabilities, serverInfo: info },
				{ [MCP_SESSION_HEADER]: randomUUID() },
			);
		}
		const { status, body } = unknownMethod(request);
		writeJson(res, status, body);
	}

	async #call(req: IncomingMessage, res: ServerResponse, principal: Principal, request: McpMessage, id: McpId): Promise<void> {
		const { service, tools, keepAliveMs, log } = this.#options;
		const params = request.params as { name?: unknown; arguments?: { task?: unknown }; _meta?: Record<string, unknown> };
		const tool = tools.find((candidate) => candidate.name === params.name);
		if (tool === undefined) {
			writeJson(res, 200, rpcError(id, new AppError("invalid_params", 400, RPC.invalidParams, `unknown tool ${String(params.name)}`)));
			return;
		}
		const meta = params._meta ?? {};
		const declaredHops = meta[HOPS_META];
		const hops = typeof declaredHops === "number" ? declaredHops : 0;
		const declaredTurn = meta[TURN_META];
		const turnId = typeof declaredTurn === "string" && validTurnId(declaredTurn) ? declaredTurn : undefined;
		const header = req.headers[TRACE_HEADER];
		const traceparent = [meta.traceparent, header].find((value): value is string => typeof value === "string" && validTraceparent(value));
		const token = meta.progressToken;

		const streaming = (req.headers.accept ?? "").includes("text/event-stream");
		const stream = streaming ? new SseStream(res, keepAliveMs) : undefined;
		let progress = 0;
		const report = (message: string) => {
			if (stream === undefined || (typeof token !== "string" && typeof token !== "number")) return;
			stream.send({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: ++progress, message } });
		};
		const heartbeat = setInterval(() => report("working"), keepAliveMs);
		heartbeat.unref();

		const controller = new AbortController();
		const key = request.current ? undefined : callKey(req, principal, id);
		if (key !== undefined) this.#calls.set(key, controller);
		res.once("close", () => {
			if (!res.writableFinished) controller.abort();
		});
		let result: object;
		try {
			if (hops > MAX_HOPS) throw new AppError("too_many_hops", 422, RPC.rejected, `this call passed through more than ${MAX_HOPS} agents`);
			log.info("mcp.call", { tool: tool.name, owner: ownerKey(principal), hops, ...(principal.agent === undefined ? {} : { runtime: principal.agent.runtime }) });
			const outcome = await service.runTask(
				principal,
				params.arguments?.task,
				{
					...(tool.profile === undefined ? {} : { profile: tool.profile }),
					metadata: { via: "mcp", tool: tool.name, [HOPS_META]: hops },
					...(turnId === undefined ? {} : { turnId }),
					...(traceparent === undefined ? {} : { traceparent }),
					onEvent: (event) => {
						if (event.type === "tool.started") report(`running ${event.name}`);
					},
					signal: controller.signal,
				},
				BACKGROUND_CONTEXT,
			);
			result = taskResult(outcome);
		} catch (error) {
			// A refusal is something the calling model can read and act on.
			result = toolError(toAppError(error, log).message);
		} finally {
			clearInterval(heartbeat);
			if (key !== undefined) this.#calls.delete(key);
		}
		result = resultFor(request, result);
		if (stream === undefined) {
			if (!res.destroyed) writeJson(res, 200, { jsonrpc: "2.0", id, result });
			return;
		}
		stream.send({ jsonrpc: "2.0", id, result });
		stream.end();
	}
}

function taskResult(outcome: TaskOutcome): object {
	if (outcome.status !== "done") return toolError(`The agent could not finish (${outcome.reason ?? outcome.status}).`);
	return { content: [{ type: "text", text: outcome.text || "(no answer)" }] };
}

function toolError(text: string): object {
	return { content: [{ type: "text", text }], isError: true };
}

function callKey(req: IncomingMessage, principal: Principal, id: unknown): string {
	const session = req.headers[MCP_SESSION_HEADER];
	return `${ownerKey(principal)}\0${typeof session === "string" ? session : ""}\0${String(id)}`;
}
