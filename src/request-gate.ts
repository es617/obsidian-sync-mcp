/**
 * Authenticate the transport routes mcp-proxy serves on a session id alone.
 *
 * mcp-proxy 6.4 (inside fastmcp 3) calls `authenticate` on POST to the MCP
 * endpoint and when a session is created, but not on:
 * - GET and DELETE on the MCP endpoint (the event stream, ending a session);
 * - POST /messages, the legacy SSE transport's tool calls.
 * There the session id was the only credential. It is random, but it is not
 * kept secret: it is written to the log, and for /messages it is in the URL,
 * so proxies log it too. The MCP spec asks for the token on every request and
 * forbids using a session for authentication.
 *
 * POST to the MCP endpoint is checked here as well: mcp-proxy authenticates it,
 * but only after it has read the whole body into memory, without a limit, so
 * anyone could make the server run out of memory. Refused here, the body is
 * never kept. mcp-proxy then checks the token a second time.
 *
 * mcp-proxy has no hook in front of these routes, so the request listener it
 * hands to http.createServer is wrapped, once per process. Remove this once
 * mcp-proxy authenticates them itself.
 */

import http, { type IncomingMessage, type RequestListener, type ServerResponse } from "node:http";

/** Resolves when the request is allowed; throws the Response to send when it isn't. */
export type Authorize = (req: IncomingMessage) => Promise<unknown>;

/** Whether mcp-proxy would serve this request, or read its body, before calling `authenticate`. */
export function needsGate(method: string | undefined, url: string | undefined, endpoint: string): boolean {
    // The same tests mcp-proxy routes by: a raw prefix for /messages, the parsed path for the endpoint.
    if (method === "POST" && url?.startsWith("/messages")) return true;
    if (method !== "GET" && method !== "DELETE" && method !== "POST") return false;
    try {
        return new URL(url ?? "", "http://localhost").pathname === endpoint;
    } catch {
        return false;
    }
}

export function gateListener(listener: RequestListener, authorize: Authorize, endpoint: string): RequestListener {
    return async (req, res) => {
        if (needsGate(req.method, req.url, endpoint)) {
            try {
                await authorize(req);
            } catch (err) {
                await refuse(req, res, err);
                return;
            }
        }
        return listener(req, res);
    };
}

async function refuse(req: IncomingMessage, res: ServerResponse, err: unknown): Promise<void> {
    // As mcp-proxy does on its own 401s, so a browser client can read the answer.
    if (req.headers.origin) res.setHeader("Access-Control-Allow-Origin", "*");
    if (!(err instanceof Response)) {
        console.error("Authentication error:", err);
        res.writeHead(401).end("Unauthorized");
        return;
    }
    res.writeHead(err.status, Object.fromEntries(err.headers)).end(await err.text());
}

const INSTALLED = Symbol.for("obsidian-sync-mcp.request-gate");

/** Gate every HTTP server created after this call. Call it before the MCP server starts. */
export function gateSessionRoutes(authorize: Authorize, endpoint: string): void {
    const target = http as typeof http & { [INSTALLED]?: true };
    if (target[INSTALLED]) return;
    target[INSTALLED] = true;
    const createServer = http.createServer;
    http.createServer = ((...args: unknown[]) => {
        const at = args.findIndex((a) => typeof a === "function");
        if (at !== -1) args[at] = gateListener(args[at] as RequestListener, authorize, endpoint);
        return (createServer as (...a: unknown[]) => http.Server)(...args);
    }) as typeof http.createServer;
}
