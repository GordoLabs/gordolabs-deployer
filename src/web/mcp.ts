// The Model Context Protocol over HTTP, as far as a server with nothing but tools needs it. No session is kept: each request
// stands for itself. Tools of today say in each request which version they speak (2026-07-28); older ones ask once, with `initialize`.
import type { IncomingMessage, ServerResponse } from "node:http";
import { readJsonObjectBody, sendJson } from "../auth/json-body";
import { APP_VERSION } from "../shared/release";
import type { AppAccess } from "../shared/server-contract";
import { INSTRUCTIONS, runTool, toolsFor, type ToolContext } from "./mcp-tools";

const MODERN = "2026-07-28";
const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26"];
const BODY_LIMIT = 64 * 1024;
const META = "io.modelcontextprotocol/";
const SERVER = { name: "gordolabs-deployer", title: "GordoLabs Deployer", version: APP_VERSION };
/** The list depends on what the person allowed. */
const CACHE = { ttlMs: 60_000, cacheScope: "private" };

const [INVALID_REQUEST, NO_METHOD, INVALID_PARAMS] = [-32600, -32601, -32602];
const [HEADER_MISMATCH, UNSUPPORTED_VERSION] = [-32020, -32022];

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** Names that a header can't hold as they are come encoded. */
function headerText(value: string | string[] | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const encoded = /^=\?base64\?(.*)\?=$/.exec(value)?.[1];
  return encoded === undefined ? value : Buffer.from(encoded, "base64").toString("utf8");
}

/** Answers one request of a tool that has already shown who it works for. */
export async function answerMcp(req: IncomingMessage, res: ServerResponse, access: AppAccess, context: ToolContext): Promise<void> {
  const body = await readJsonObjectBody(req, BODY_LIMIT);
  const id = body.ok && (typeof body.value.id === "string" || typeof body.value.id === "number") ? body.value.id : null;
  const fail = (status: number, code: number, message: string, data?: Json): void =>
    sendJson(req, res, status, { jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } });
  if (!body.ok) return fail(body.status, INVALID_REQUEST, "Send one JSON-RPC message as JSON.");
  const { jsonrpc, method, params = {} } = body.value;
  if (jsonrpc !== "2.0" || typeof method !== "string" || !isObject(params)) return fail(400, INVALID_REQUEST, "This is not a JSON-RPC request.");
  if (body.value.id === undefined) {
    res.writeHead(202).end();
    return;
  }
  if (id === null) return fail(400, INVALID_REQUEST, "A request needs an id.");

  const header = req.headers["mcp-protocol-version"];
  const meta = isObject(params._meta) ? params._meta : {};
  const version = meta[`${META}protocolVersion`];
  const modern = version !== undefined || (header !== undefined && !LEGACY.includes(String(header)));
  if (modern) {
    if (version !== header) return fail(400, HEADER_MISMATCH, "The MCP-Protocol-Version header and the version in _meta have to be the same.");
    if (version !== MODERN) return fail(400, UNSUPPORTED_VERSION, "Unsupported protocol version", { supported: [MODERN, ...LEGACY], requested: version });
    if (req.headers["mcp-method"] !== method) return fail(400, HEADER_MISMATCH, "The Mcp-Method header does not name the method of the request.");
    if (method === "tools/call" && headerText(req.headers["mcp-name"]) !== params.name) return fail(400, HEADER_MISMATCH, "The Mcp-Name header does not name the tool of the request.");
    if (!isObject(meta[`${META}clientCapabilities`])) return fail(400, INVALID_PARAMS, `_meta needs ${META}clientCapabilities.`);
  }
  const succeed = (result: Json): void =>
    sendJson(req, res, 200, { jsonrpc: "2.0", id, result: modern ? { resultType: "complete", ...result, _meta: { [`${META}serverInfo`]: SERVER } } : result });

  switch (method) {
    case "tools/list": return succeed({ tools: toolsFor(access), ...(modern ? CACHE : {}) });
    case "tools/call": {
      if (typeof params.name !== "string" || (params.arguments !== undefined && !isObject(params.arguments))) return fail(modern ? 400 : 200, INVALID_PARAMS, "Name a tool, and give its arguments as an object.");
      const { text, failed } = await runTool(access, params.name, params.arguments ?? {}, context);
      return succeed({ content: [{ type: "text", text }], ...(failed ? { isError: true } : {}) });
    }
  }
  if (modern && method === "server/discover") return succeed({ supportedVersions: [MODERN], capabilities: { tools: {} }, instructions: INSTRUCTIONS, ...CACHE });
  if (!modern && method === "ping") return succeed({});
  if (!modern && method === "initialize") {
    const wanted = String(params.protocolVersion);
    return succeed({ protocolVersion: LEGACY.includes(wanted) ? wanted : LEGACY[0], capabilities: { tools: {} }, serverInfo: SERVER, instructions: INSTRUCTIONS });
  }
  fail(modern ? 404 : 200, NO_METHOD, "Method not found");
}
