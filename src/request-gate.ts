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
 * never kept, and the connection is closed. mcp-proxy then checks the token a
 * second time.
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

/**
 * How long the body of a refused request is still read, and dropped, before
 * the connection is closed. A client that sends its whole body before it reads
 * the answer, such as an expired token on a large tool call, then gets the 401
 * and can refresh, rather than a reset connection.
 */
export const REFUSED_BODY_DRAIN_MS = 10_000;

export function gateListener(listener: RequestListener, authorize: Authorize, endpoint: string, drainMs = REFUSED_BODY_DRAIN_MS): RequestListener {
    return async (req, res) => {
        if (needsGate(req.method, req.url, endpoint)) {
            try {
                await authorize(req);
            } catch (err) {
                await refuse(req, res, err, drainMs);
                return;
            }
        }
        return listener(req, res);
    };
}

async function refuse(req: IncomingMessage, res: ServerResponse, err: unknown, drainMs: number): Promise<void> {
    // As mcp-proxy does on its own 401s, so a browser client can read the answer.
    if (req.headers.origin) res.setHeader("Access-Control-Allow-Origin", "*");
    let status = 401;
    let headers: Record<string, string> = {};
    let text = "Unauthorized";
    if (err instanceof Response) {
        status = err.status;
        headers = Object.fromEntries(err.headers);
        text = await err.text();
    } else {
        console.error("Authentication error:", err);
    }
    // The whole answer goes out now, but the response ends, and with it the
    // connection, only once the body is through or drainMs has passed. The
    // body is never kept, and nobody can keep streaming one.
    res.writeHead(status, { ...headers, "Content-Length": String(Buffer.byteLength(text)), Connection: "close" });
    res.write(text);
    const close = () => {
        clearTimeout(timer);
        res.end();
    };
    const timer = setTimeout(close, drainMs);
    req.once("end", close);
    req.once("error", close);
    req.resume();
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
