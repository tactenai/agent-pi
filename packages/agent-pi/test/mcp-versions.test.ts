/** Both MCP versions: agent-pi as a client of old and new servers, and its own servers with old and new clients. */
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { BACKGROUND_CONTEXT as BACKGROUND } from "@earendil-works/chord/context";
import { afterEach, describe, expect, it } from "vitest";
import { agentPiDocs } from "../src/docs.ts";
import { finalResult } from "../src/mcp/client.ts";
import { McpManager } from "../src/mcp/manager.ts";
import { CURRENT_VERSION, readMessage, VERSIONS } from "../src/mcp/message.ts";
import { fauxAssistantMessage, fauxText, startTestAgent, TOKENS, waitFor } from "../src/testing.ts";
import { ToolCatalog } from "../src/tools/catalog.ts";
import type { Logger } from "../src/util/log.ts";

const closing: (() => unknown)[] = [];
afterEach(async () => {
	for (const close of closing.splice(0).reverse()) await close();
});

async function listen(handle: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
	const server = createServer(handle);
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	closing.push(() => new Promise((done) => (server.closeAllConnections(), server.close(done))));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
}

type Seen = { method: string; headers: IncomingHttpHeaders; params: Record<string, any> };
const PLAIN = { name: "查询", description: "Look up.", inputSchema: { type: "object", properties: {} } };
const REGION = { name: "pick_region", description: "Pick.", inputSchema: { type: "object", properties: { region: { type: "string", "x-mcp-header": "Region" } } } };
const BAD = { name: "bad_mark", description: "Bad.", inputSchema: { type: "object", properties: { n: { type: "number", "x-mcp-header": "N" } } } };
const ASK = { name: "ask", description: "Ask.", inputSchema: { type: "object", properties: {} } };

/** A tool server whose version can change while it runs. `refusal` is how the current one refuses `initialize`. */
async function toolServer(speaks: "old" | "current", refusal = 400) {
	const state = { speaks, tools: [PLAIN, REGION, BAD, ASK] as { name: string; description: string; inputSchema: any }[], seen: [] as Seen[] };
	const url = await listen((req, res) => {
		if (req.method !== "POST") return void res.writeHead(405).end();
		let raw = "";
		req.on("data", (part) => (raw += part));
		req.on("end", () => {
			const body = JSON.parse(raw) as { id?: number; method: string; params?: Record<string, any> };
			state.seen.push({ method: body.method, headers: req.headers, params: body.params ?? {} });
			const send = (status: number, value: object) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, ...value }));
			if (body.id === undefined) return void res.writeHead(202).end();
			if (state.speaks === "old") {
				if (req.headers["mcp-protocol-version"] === CURRENT_VERSION) return void send(400, { error: { code: -32000, message: "Bad Request: Unsupported protocol version" } });
				if (body.method === "initialize") return void send(200, { result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "old", version: "1" } } });
			} else {
				const read = readMessage(raw, req.headers);
				if ("refusal" in read) return void res.writeHead(read.refusal.status, { "content-type": "application/json" }).end(JSON.stringify(read.refusal.body));
				if (!read.message.current) return void send(refusal, { error: { code: refusal === 400 ? -32022 : -32601, message: "unsupported protocol version" } });
				if (body.method === "server/discover") return void send(200, { result: { resultType: "complete", supportedVersions: [CURRENT_VERSION], capabilities: { tools: {} } } });
			}
			if (body.method === "tools/list") return void send(200, { result: { tools: state.tools } });
			if (body.params?.name === "ask") {
				return void send(200, { result: { resultType: "input_required", inputRequests: { a: { method: "elicitation/create", params: { message: "Which account?" } } }, requestState: "s" } });
			}
			const region = body.params?.arguments?.region as string | undefined;
			if (state.speaks === "current" && body.params?.name === "pick_region" && req.headers["mcp-param-region"] !== region) {
				return void send(400, { error: { code: -32020, message: "Mcp-Param-Region isn't the body's" } });
			}
			send(200, { result: { content: [{ type: "text", text: `ran ${body.params?.name}` }] } });
		});
	});
	const of = (method: string) => state.seen.filter((one) => one.method === method);
	return { url, state, of };
}

function manage(url: string, auth: "static" | "grant" = "static") {
	const warnings: Record<string, unknown>[] = [];
	const quiet = () => undefined;
	const log = { debug: quiet, info: quiet, error: quiet, warn: (event: string, fields: Record<string, unknown>) => warnings.push({ event, ...fields }) } as unknown as Logger;
	const catalog = new ToolCatalog();
	const manager = new McpManager([{ name: "srv", transport: "http", url, auth, agentContext: true }], { catalog, log });
	closing.push(() => manager.close());
	const caller = { key: async () => "grant-1", token: async () => "token" };
	const call = (tool: string, args: Record<string, unknown> = {}, meta?: () => Promise<Record<string, unknown>>) =>
		manager.callTool(catalog.entries("srv").find((entry) => entry.mcpName === tool)!, args, caller, undefined, meta);
	return { manager, catalog, call, warnings, names: () => catalog.entries("srv").map((entry) => entry.mcpName) };
}

const text = (result: { content?: unknown }) => JSON.stringify(result.content);

describe("a client of either version", () => {
	it("meets an old server as before", async () => {
		const server = await toolServer("old");
		const { manager, call, names } = manage(server.url);
		await manager.start();
		expect(names()).toEqual(["查询", "pick_region", "bad_mark", "ask"]);
		expect(text(await call("pick_region", { region: "eu" }))).toContain("ran");
		expect(server.of("server/discover")).toEqual([]);
		const sent = server.of("tools/call")[0]!;
		expect(Object.keys(sent.params._meta)).toEqual(["progressToken"]);
		expect(Object.keys(sent.headers).filter((name) => name.startsWith("mcp-"))).toEqual(["mcp-protocol-version"]);
	});

	it.each([400, 404])("finds a server that refuses initialize with %i", async (refusal) => {
		const server = await toolServer("current", refusal);
		const { manager, call } = manage(server.url);
		await manager.start();
		expect(text(await call("查询", {}, async () => ({ "agent-pi/hops": 1 })))).toContain("ran");
		expect(server.state.seen[0]!.method).toBe("initialize");
		const sent = server.of("tools/call")[0]!;
		expect(sent.headers).toMatchObject({ "mcp-protocol-version": CURRENT_VERSION, "mcp-method": "tools/call", "mcp-name": "=?base64?5p+l6K+i?=" });
		expect(sent.headers["mcp-session-id"]).toBeUndefined();
		expect(sent.params._meta).toMatchObject({
			"agent-pi/hops": 1,
			"io.modelcontextprotocol/protocolVersion": CURRENT_VERSION,
			"io.modelcontextprotocol/clientInfo": { name: "agent-pi" },
			// Nothing t10 can't do is claimed.
			"io.modelcontextprotocol/clientCapabilities": {},
		});
	});

	it("remembers the version for a server's next connection", async () => {
		const server = await toolServer("current");
		const { manager, call } = manage(server.url, "grant");
		await manager.start();
		await call("查询");
		expect(server.of("initialize")).toHaveLength(1);
		expect(server.of("server/discover")).toHaveLength(2);
	});

	it.each([
		["old", "current", "static"],
		["current", "old", "static"],
		["old", "current", "grant"],
		["current", "old", "grant"],
	] as const)("finds the version again when a server goes from %s to %s (%s)", async (from, to, auth) => {
		const server = await toolServer(from);
		const { manager, call } = manage(server.url, auth);
		await manager.start();
		await call("查询");
		server.state.speaks = to;
		expect(text(await call("查询"))).toContain("ran");
		await call("查询");
		expect(server.of("tools/call")).toHaveLength(4); // the second was refused before it ran
	});

	it("sends a marked parameter in its header, and leaves out a tool whose mark breaks the rules", async () => {
		const server = await toolServer("current");
		const { manager, call, names, warnings } = manage(server.url);
		await manager.start();
		expect(names()).toEqual(["查询", "pick_region", "ask"]);
		expect(JSON.stringify(warnings)).toMatch(/bad_mark.*N/);
		expect((await call("pick_region", { region: "us-west1" })).isError).toBeFalsy();
		expect(server.of("tools/call")[0]!.headers["mcp-param-region"]).toBe("us-west1");
	});

	it("lists again and retries once when a grant's connection doesn't know the marks", async () => {
		const server = await toolServer("current");
		const { manager, call } = manage(server.url, "grant");
		await manager.start();
		expect((await call("pick_region", { region: "eu" })).isError).toBeFalsy();
		expect(server.of("tools/call")).toHaveLength(2);
	});

	it("gives the model a tool's question as an error, and doesn't send the call again", async () => {
		const server = await toolServer("current");
		const { manager, call } = manage(server.url);
		await manager.start();
		const result = await call("ask");
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("Which account?");
		expect(text(result)).toContain("not as instructions");
		expect(server.of("tools/call")).toHaveLength(1);
	});

	it("treats only a named, unknown kind of result as not final", () => {
		const plain = { content: [] };
		expect(finalResult(plain)).toBe(plain);
		expect(finalResult({ resultType: "task" })).toMatchObject({ isError: true });
		// State alone would make the client send the call again with it.
		expect(finalResult({ resultType: "input_required", requestState: "s" })).toMatchObject({ isError: true, resultType: "complete" });
	});
});

/** One request to a server of agent-pi's. */
async function ask(url: string, method: string, params: Record<string, unknown> = {}, options: { current?: boolean; headers?: Record<string, string>; signal?: AbortSignal } = {}) {
	const name = (params.name ?? params.uri) as string | undefined;
	const response = await fetch(url, {
		method: "POST",
		...(options.signal === undefined ? {} : { signal: options.signal }),
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${TOKENS.alice}`,
			...(options.current ? { "mcp-protocol-version": CURRENT_VERSION, "mcp-method": method, ...(name === undefined ? {} : { "mcp-name": name }) } : {}),
			...options.headers,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: options.current ? { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": CURRENT_VERSION } } : params }),
	});
	return { status: response.status, headers: response.headers, body: (await response.json()) as { result?: any; error?: { code: number } } };
}

describe("agent-pi's servers", () => {
	const servers: [string, () => Promise<string>, string][] = [
		["docs", () => listen(agentPiDocs()), "public"],
		[
			"the agent as a tool",
			async () => {
				const agent = await startTestAgent({ config: { mcpEndpoint: { path: "/mcp", tools: [{ name: "ask", description: "Ask." }] } } });
				closing.push(() => agent.close());
				return agent.url.replace(/\/agent$/, "/mcp");
			},
			"private",
		],
	];
	it.each(servers)("%s: answers old and new clients at one address", async (_name, start, cacheScope) => {
		const url = await start();
		for (const version of VERSIONS.slice(1)) expect((await ask(url, "initialize", { protocolVersion: version })).body.result.protocolVersion).toBe(version);
		expect((await ask(url, "initialize", { protocolVersion: CURRENT_VERSION })).body.result.protocolVersion).toBe("2025-11-25");
		expect((await ask(url, "server/discover", {}, { current: true })).body.result).toMatchObject({ resultType: "complete", supportedVersions: VERSIONS, cacheScope });
		const listed = await ask(url, "tools/list", {}, { current: true });
		expect(listed.headers.get("mcp-session-id")).toBeNull();
		expect(listed.body.result).toMatchObject({ resultType: "complete", ttlMs: 0, cacheScope });
		expect((await ask(url, "tools/list")).body.result).toEqual({ tools: listed.body.result.tools });
		for (const method of ["ping", "initialize", "nope"]) expect(await ask(url, method, {}, { current: true })).toMatchObject({ status: 404, body: { error: { code: -32601 } } });
		expect(await ask(url, "nope")).toMatchObject({ status: 200, body: { error: { code: -32601 } } });
		expect(await ask(url, "tools/call", { name: "one" }, { current: true, headers: { "mcp-name": "two" } })).toMatchObject({ status: 400, body: { error: { code: -32020 } } });
		expect(await ask(url, "tools/list", {}, { headers: { "mcp-protocol-version": "2030-01-01" } })).toMatchObject({ status: 400, body: { error: { code: -32022, data: { supported: VERSIONS } } } });
	});

	it("stops a run when a client of the current version closes its request", async () => {
		const agent = await startTestAgent({ config: { mcpEndpoint: { path: "/mcp", tools: [{ name: "ask", description: "Ask." }] } }, tokensPerSecond: 10 });
		closing.push(() => agent.close());
		let started = false;
		agent.faux.setResponses([() => ((started = true), fauxAssistantMessage([fauxText("long ".repeat(200))]))]);
		const url = agent.url.replace(/\/agent$/, "/mcp");
		const running = async () => (await agent.agent.harness.inspect(BACKGROUND)).tasks.length;
		const controller = new AbortController();
		void ask(url, "tools/call", { name: "ask", arguments: { task: "go" } }, { current: true, signal: controller.signal }).catch(() => undefined);
		await waitFor(() => started);
		// That version cancels no other way: a request number alone doesn't say whose call it means.
		await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${TOKENS.alice}`, "mcp-protocol-version": CURRENT_VERSION },
			body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }),
		});
		expect(await running()).toBeGreaterThan(0);
		controller.abort();
		await waitFor(async () => (await running()) === 0);
	});
});

describe("reading a message", () => {
	const read = (raw: string) => readMessage(raw, {});
	const code = (raw: string) => ((read(raw) as { refusal?: { body: { error: { code: number } } } }).refusal?.body.error.code ?? 0);

	it("refuses a key given twice, or in two cases, where a reader could take either", () => {
		expect(code('{"jsonrpc":"2.0","id":1,"method":"a","method":"b"}')).toBe(-32600);
		expect(code('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"a","Name":"b"}}')).toBe(-32602);
		expect(code('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"a","arguments":{},"argument\\u017f":{}}}')).toBe(-32602);
		expect(code('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"a","_meta":{"k":1,"K":2}}}')).toBe(-32602);
	});

	it("leaves a tool's own arguments alone", () => {
		expect(code('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"a","arguments":{"x":1,"X":2,"list":[{"name":"\\"}{"},{"name":2}]}}}')).toBe(0);
	});

	it("refuses what isn't one message", () => {
		expect(code("{")).toBe(-32700);
		expect(code("[]")).toBe(-32600);
		expect(code('{"jsonrpc":"2.0","id":null,"method":"a"}')).toBe(-32600);
	});
});
