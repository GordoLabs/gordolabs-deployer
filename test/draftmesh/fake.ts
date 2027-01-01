// A DraftMesh as far as the Deployer uses one: its sign-in, and the tools behind /mcp.
import { createHash, randomUUID } from "node:crypto";

export const ADDRESS = "https://docs.example.com";

export function fakeDraftmesh() {
  const state = {
    canCreate: true, registers: true, pageSize: 60, name: "Ada Lovelace",
    /** The access tokens that are good, and the refresh tokens. */
    access: new Set<string>(), refresh: new Set<string>(),
    workspaces: new Map<string, { name: string; files: Map<string, { content: string | Buffer; versionId: string }> }>(),
    calls: [] as string[], requests: [] as { url: string; init: RequestInit }[],
    /** Runs before a tool, for what other people do meanwhile. */
    before: (_tool: string, _args: any): void => undefined,
    down: false,
  };
  const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  const grant = (): Response => {
    const [access_token, refresh_token] = [`access-${randomUUID()}`, `refresh-${randomUUID()}`];
    state.access.add(access_token);
    state.refresh.add(refresh_token);
    return json({ access_token, refresh_token, token_type: "Bearer", expires_in: 3600 });
  };
  const challenges = new Map<string, string>();

  function tool(name: string, args: any): { value?: unknown; code?: string } {
    state.calls.push(name);
    state.before(name, args);
    const files = state.workspaces.get(args.workspaceId)?.files;
    const file = files?.get(args.path);
    switch (name) {
      case "whoami": return { value: { onBehalfOf: { displayName: state.name } } };
      case "list_workspaces": return { value: [...state.workspaces].map(([ws, { name: path }]) => ({ ws, path })) };
      case "create_workspace": {
        if ([...state.workspaces.values()].some((w) => w.name === args.name)) return { code: "already_exists" };
        const ws = `ws-${state.workspaces.size + 1}`;
        state.workspaces.set(ws, { name: args.name, files: new Map() });
        return { value: { ws, path: args.name } };
      }
      case "read_doc": {
        if (!file) return { code: "not_found" };
        const all = String(file.content);
        const end = args.offset + state.pageSize;
        return { value: { content: all.slice(args.offset, end), versionId: file.versionId, nextOffset: end < all.length ? end : null } };
      }
      case "read_asset": return file ? { value: { versionId: file.versionId, contentHash: `sha256:${createHash("sha256").update(file.content).digest("hex")}` } } : { code: "not_found" };
      case "save_doc":
        if (!files) return { code: "not_found" };
        if (file && args.baseVersionId === undefined) return { code: "base_required" };
        if (args.baseVersionId !== file?.versionId) return { code: "precondition_failed" };
        if (args.preserveMarkers && (String(file?.content).match(/<!-- @draftmesh.*?-->/g) ?? []).some((marker) => !args.content.includes(marker))) return { code: "unprocessable" };
        files.set(args.path, { content: args.content ?? Buffer.from(args.contentBase64, "base64"), versionId: randomUUID() });
        return { value: { versionId: "new" } };
      case "delete_doc": return files!.delete(args.path) ? { value: {} } : { code: "not_found" };
      default: throw new Error(`No tool ${name}`);
    }
  }

  const fetchFn = (async (input: string, init: RequestInit = {}) => {
    state.requests.push({ url: input, init });
    if (state.down) throw new TypeError("fetch failed");
    const url = new URL(input);
    if (url.origin !== ADDRESS) throw new TypeError("fetch failed");
    const form = new URLSearchParams(String(init.body ?? ""));
    switch (url.pathname) {
      case "/.well-known/oauth-protected-resource/mcp": return json({ resource: `${ADDRESS}/mcp`, authorization_servers: [ADDRESS] });
      case "/.well-known/oauth-authorization-server": return json({
        issuer: ADDRESS, authorization_endpoint: `${ADDRESS}/oauth/authorize`, token_endpoint: `${ADDRESS}/oauth/token`, code_challenge_methods_supported: ["S256"],
        ...(state.registers ? { registration_endpoint: `${ADDRESS}/oauth/register` } : {}),
      });
      case "/oauth/register": return json({ client_id: "client-1" }, 201);
      case "/oauth/token": {
        if (form.get("resource") !== `${ADDRESS}/mcp` || form.get("client_id") !== "client-1") return json({ error: "invalid_request" }, 400);
        if (form.get("grant_type") === "refresh_token") return state.refresh.delete(form.get("refresh_token")!) ? grant() : json({ error: "invalid_grant" }, 400);
        const challenge = createHash("sha256").update(form.get("code_verifier")!).digest("base64url");
        return challenges.get(form.get("code")!) === challenge && challenges.delete(form.get("code")!) ? grant() : json({ error: "invalid_grant" }, 400);
      }
      case "/mcp": {
        if (!state.access.has(new Headers(init.headers).get("authorization")?.slice(7) ?? "")) return json({ error: "unauthorized" }, 401);
        const { id, method, params } = JSON.parse(String(init.body));
        const result = method === "tools/list" ? { tools: [{ name: "list_workspaces" }, ...(state.canCreate ? [{ name: "create_workspace" }] : [])] } : (() => {
          const { value, code } = tool(params.name, params.arguments);
          return { content: [{ type: "text", text: JSON.stringify(code ? { code, message: "No." } : value) }], ...(code ? { isError: true } : {}) };
        })();
        return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      default: return json({ error: "not_found" }, 404);
    }
  }) as unknown as typeof fetch;

  return {
    state, fetchFn,
    /** What the person does in the browser: the answer that comes back. */
    approve(url: string): URLSearchParams {
      const asked = new URL(url).searchParams;
      const code = randomUUID();
      challenges.set(code, asked.get("code_challenge")!);
      return new URLSearchParams({ code, state: asked.get("state")!, iss: ADDRESS });
    },
    file: (path: string, ws = "ws-1") => state.workspaces.get(ws)?.files.get(path),
    edit(path: string, change: (text: string) => string, ws = "ws-1"): void {
      const file = state.workspaces.get(ws)!.files.get(path)!;
      file.content = change(String(file.content));
      file.versionId = randomUUID();
    },
  };
}
