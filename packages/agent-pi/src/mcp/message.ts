/**
 * How agent-pi's own MCP servers (`docs.ts`, `transport/mcp.ts`) read a message, as the t10 workspace's
 * `contracts/mcp/README.md` asks of every t10 server: the current version, whose requests each say their version and
 * repeat themselves in headers, and the ones before it, which start with `initialize`, at one address.
 */
import type { IncomingHttpHeaders } from "node:http";

export const CURRENT_VERSION = "2026-07-28";
/** The MCP versions agent-pi's servers speak, newest first. */
export const VERSIONS: readonly string[] = [CURRENT_VERSION, "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const META_VERSION = "io.modelcontextprotocol/protocolVersion";

export type McpId = string | number;
export type McpMessage = {
	/** Absent for a notification. */
	readonly id?: McpId;
	readonly method: string;
	readonly params: Record<string, unknown>;
	/** Whether the client speaks the current version, not one before it. */
	readonly current: boolean;
};
export type McpRefusal = { readonly status: number; readonly body: unknown };

/** One JSON-RPC message, or the HTTP answer that refuses it. */
export function readMessage(raw: string, headers: IncomingHttpHeaders): { readonly message: McpMessage } | { readonly refusal: McpRefusal } {
	const refuse = (status: number, code: number, message: string, id: McpId | null = null, data?: unknown) => ({
		refusal: { status, body: { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } } },
	});
	let top: unknown;
	try {
		top = JSON.parse(raw);
	} catch {
		return refuse(400, -32700, "the body isn't a JSON-RPC message");
	}
	if (!isObject(top)) return refuse(400, -32600, "the body isn't one JSON-RPC message");
	const repeated = repeatedKey(raw, []);
	const { id, method } = top;
	if (repeated !== undefined || top.jsonrpc !== "2.0" || typeof method !== "string" || method === "" || (id !== undefined && typeof id !== "string" && typeof id !== "number")) {
		return refuse(400, -32600, repeated === undefined ? "not a JSON-RPC 2.0 request" : `${JSON.stringify(repeated)} is given twice`);
	}
	const params = top.params ?? {};
	const meta = isObject(params) ? (params._meta ?? {}) : {};
	const asked = isObject(meta) ? meta[META_VERSION] : undefined;
	const version = headers["mcp-protocol-version"];
	const current = [version, asked].some((v) => typeof v === "string" && v !== "" && (v === CURRENT_VERSION || !VERSIONS.includes(v)));
	const message: McpMessage = { ...(id === undefined ? {} : { id }), method, params: isObject(params) ? params : {}, current };
	if (id === undefined) return { message };

	const invalid = (why: string) => refuse(current ? 400 : 200, -32602, `params aren't valid: ${why}`, id);
	if (!isObject(params)) return invalid("not an object");
	if (!isObject(meta)) return invalid("_meta isn't an object");
	const twice = repeatedKey(raw, ["params"]) ?? repeatedKey(raw, ["params", "_meta"]);
	if (twice !== undefined) return invalid(`${JSON.stringify(twice)} is given twice`);
	if (asked !== undefined && typeof asked !== "string") return invalid(`${META_VERSION} isn't a string`);
	const nameKey = method === "tools/call" || method === "prompts/get" ? "name" : method === "resources/read" ? "uri" : undefined;
	const name = nameKey === undefined ? undefined : params[nameKey];
	if (name !== undefined && typeof name !== "string") return invalid(`${nameKey} isn't a string`);
	if (!current) return { message };

	const unknown = [version, asked].find((v) => typeof v === "string" && v !== "" && !VERSIONS.includes(v));
	if (unknown !== undefined) return refuse(400, -32022, "unsupported protocol version", id, { supported: VERSIONS, requested: unknown });
	const mismatch = (what: string) => refuse(400, -32020, what, id);
	if (version === undefined) return mismatch("MCP-Protocol-Version is missing");
	if (asked === undefined || asked === "") return refuse(400, -32602, `_meta doesn't name the protocol version (${META_VERSION})`, id);
	// Node joins a header given twice with a comma, so it matches nothing.
	if (version !== asked) return mismatch("MCP-Protocol-Version isn't the version in _meta");
	if (headers["mcp-method"] !== method) return mismatch("Mcp-Method is missing or isn't the body's method");
	if (nameKey !== undefined && (name === undefined || decodeHeader(headers["mcp-name"]) !== name)) return mismatch("Mcp-Name is missing or isn't what the body names");
	return { message };
}

/** A result as the client's version writes one. `cache` is for the lists, reads and discovery that version lets clients keep. */
export function resultFor(message: McpMessage, result: object, cache?: "public" | "private"): object {
	if (!message.current) return result;
	return { resultType: "complete", ...result, ...(cache === undefined ? {} : { ttlMs: 0, cacheScope: cache }) };
}

/** What `initialize` answers a client of an older version that asks for `requested`. */
export function handshakeVersion(requested: unknown): string {
	return typeof requested === "string" && requested !== CURRENT_VERSION && VERSIONS.includes(requested) ? requested : VERSIONS[1]!;
}

/** What `server/discover` answers, beside the server's capabilities and instructions. */
export function discovery(info: { readonly name: string; readonly title?: string; readonly version: string }): object {
	return { supportedVersions: VERSIONS, _meta: { "io.modelcontextprotocol/serverInfo": info } };
}

/** An unknown method: 404 to a client of the current version, 200 to an older one. */
export function unknownMethod(message: McpMessage): McpRefusal {
	return { status: message.current ? 404 : 200, body: { jsonrpc: "2.0", id: message.id ?? null, error: { code: -32601, message: "unknown method" } } };
}

function decodeHeader(value: string | string[] | undefined): string | undefined {
	if (typeof value !== "string" || !value.startsWith("=?base64?")) return typeof value === "string" ? value : undefined;
	const encoded = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/.exec(value)?.[1];
	return encoded === undefined || encoded.length % 4 !== 0 ? undefined : Buffer.from(encoded, "base64").toString("utf8");
}

export function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A key the object at `path` gives twice, or in two cases. `JSON.parse` keeps the last and other readers match without
 * case, so two of them on one request's way could check one tool and run another. `raw` is known to be valid JSON.
 */
function repeatedKey(raw: string, path: readonly string[]): string | undefined {
	const strings = /"(?:[^"\\]|\\.)*"/y;
	const seen = new Set<string>();
	/** The object keys and array brackets that hold the position. */
	const at: (string | undefined)[] = [];
	const inPath = () => at.length === path.length + 1 && path.every((key, i) => at[i] === key);
	for (let i = 0; i < raw.length; i++) {
		const c = raw[i];
		if (c === '"') {
			strings.lastIndex = i;
			const text = strings.exec(raw)![0];
			i += text.length - 1;
			let next = i + 1;
			while (/\s/.test(raw[next] ?? "")) next++;
			if (raw[next] !== ":") continue;
			const key = JSON.parse(text) as string;
			at[at.length - 1] = key;
			if (!inPath()) continue;
			const fold = key.toLowerCase().replaceAll("ſ", "s").replaceAll("\u212a", "k");
			if (seen.has(fold)) return key;
			seen.add(fold);
		} else if (c === "{" || c === "[") at.push(undefined);
		else if (c === "}" || c === "]") at.pop();
	}
	return undefined;
}
