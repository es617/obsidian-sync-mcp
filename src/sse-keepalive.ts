/**
 * Keep idle MCP event streams alive (#84).
 *
 * The MCP SDK's own Streamable HTTP transport writes an SSE comment every 15 s,
 * but mcp-proxy 6.4 (inside fastmcp 3) bundles an older copy of that transport
 * without it, and the SDK's is never used. An idle standalone `GET /mcp` stream
 * then stays silent, and clients with an idle-read timeout (Claude Code: 360 s)
 * drop and reopen it all day.
 *
 * So every `text/event-stream` response gets a `: keepalive` comment on an
 * interval until it closes. Clients ignore SSE comment lines. The transport
 * writes each event as one chunk, so a comment written here lands between
 * events, never inside one. Like http-charset.ts, this wraps
 * ServerResponse.writeHead, which every response goes through.
 *
 * Remove this once fastmcp is on MCP SDK 2.x and mcp-proxy can be upgraded.
 */

import { ServerResponse } from "node:http";

export const DEFAULT_SSE_KEEPALIVE_SECONDS = 15;

/** MCP_SSE_KEEPALIVE_SECONDS: unset or empty is the default, 0 turns keep-alives off. */
export function parseSseKeepAlive(raw: string | undefined): number {
    if (raw === undefined || raw.trim() === "") return DEFAULT_SSE_KEEPALIVE_SECONDS;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) throw new Error(`MCP_SSE_KEEPALIVE_SECONDS must be a non-negative integer, got '${raw}'.`);
    return n;
}

const EVENT_STREAM = /^\s*text\/event-stream\s*(?:;|$)/i;
const INSTALLED = Symbol.for("obsidian-sync-mcp.sse-keepalive");
let intervalMs = 0;
let active = 0;

/** Number of streams with a running keep-alive timer (for tests). */
export function activeKeepAlives(): number {
    return active;
}

/** Wrap ServerResponse.writeHead, once per process; `ms` of 0 turns keep-alives off. */
export function keepSseStreamsAlive(ms: number): void {
    intervalMs = ms;
    const proto = ServerResponse.prototype as ServerResponse & { [INSTALLED]?: true };
    if (proto[INSTALLED]) return;
    proto[INSTALLED] = true;

    const writeHead = proto.writeHead;
    proto.writeHead = function (this: ServerResponse, ...args: unknown[]) {
        const result = writeHead.apply(this, args as Parameters<typeof writeHead>);
        // writeHead(statusCode, [statusMessage], [headers])
        const headers = args[typeof args[1] === "string" ? 2 : 1];
        const type = contentType(headers) ?? this.getHeader("content-type");
        if (intervalMs > 0 && typeof type === "string" && EVENT_STREAM.test(type)) arm(this, intervalMs);
        return result;
    } as typeof writeHead;
}

function arm(res: ServerResponse, ms: number): void {
    active++;
    const timer = setInterval(() => {
        if (res.writableEnded || res.destroyed) return stop();
        res.write(": keepalive\n\n");
    }, ms);
    timer.unref();
    let stopped = false;
    function stop() {
        if (stopped) return;
        stopped = true;
        active--;
        clearInterval(timer);
    }
    res.once("close", stop);
    res.once("finish", stop);
}

/** Content-Type from writeHead's headers argument: an object, a flat [name, value, ...] list, or [name, value] pairs. */
function contentType(headers: unknown): string | undefined {
    const isType = (name: unknown) => typeof name === "string" && name.toLowerCase() === "content-type";
    if (Array.isArray(headers)) {
        for (let i = 0; i < headers.length; i++) {
            const h = headers[i];
            if (Array.isArray(h) && isType(h[0]) && typeof h[1] === "string") return h[1];
            if (i % 2 === 0 && isType(h) && typeof headers[i + 1] === "string") return headers[i + 1] as string;
        }
        return undefined;
    }
    if (headers && typeof headers === "object") {
        for (const [name, value] of Object.entries(headers)) if (isType(name) && typeof value === "string") return value;
    }
    return undefined;
}
