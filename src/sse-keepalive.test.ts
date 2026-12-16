import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, request, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { activeKeepAlives, keepSseStreamsAlive, parseSseKeepAlive, DEFAULT_SSE_KEEPALIVE_SECONDS } from "./sse-keepalive.js";

describe("parseSseKeepAlive", () => {
    it("defaults when unset or empty, accepts 0 and positive integers", () => {
        assert.equal(parseSseKeepAlive(undefined), DEFAULT_SSE_KEEPALIVE_SECONDS);
        assert.equal(parseSseKeepAlive(" "), DEFAULT_SSE_KEEPALIVE_SECONDS);
        assert.equal(parseSseKeepAlive("0"), 0);
        assert.equal(parseSseKeepAlive("30"), 30);
    });

    it("refuses anything else", () => {
        for (const raw of ["-1", "1.5", "abc"]) assert.throws(() => parseSseKeepAlive(raw), /MCP_SSE_KEEPALIVE_SECONDS/);
    });
});

describe("keepSseStreamsAlive", () => {
    // Event streams set Content-Type each way Node allows, and stay open until the client leaves.
    const routes: Record<string, (res: ServerResponse) => void> = {
        "/object": (res) => res.writeHead(200, { "Content-Type": "text/event-stream" }).write("event: message\ndata: {\"a\":1}\n\n"),
        "/message": (res) => res.writeHead(200, "OK", { "content-type": "text/event-stream; charset=utf-8" }).write("data: x\n\n"),
        "/flat-array": (res) => res.writeHead(200, ["Content-Type", "text/event-stream"]).write("data: x\n\n"),
        "/set-header": (res) => {
            res.setHeader("Content-Type", "text/event-stream");
            res.writeHead(200).write("data: x\n\n");
        },
        "/json": (res) => {
            res.writeHead(200, { "Content-Type": "application/json" }).write("{");
            setTimeout(() => res.end("}"), 120);
        },
    };
    let server: Server;
    let port: number;

    before(async () => {
        keepSseStreamsAlive(30);
        server = createServer((req, res) => routes[req.url ?? ""]?.(res));
        await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
        port = (server.address() as AddressInfo).port;
    });

    after(async () => {
        server.closeAllConnections();
        await new Promise<void>((r) => server.close(() => r()));
        keepSseStreamsAlive(0);
    });

    /** Read a response for `ms`, then disconnect; resolves with the body received. */
    function read(path: string, ms: number): Promise<string> {
        return new Promise((resolve, reject) => {
            let body = "";
            const req = request({ host: "127.0.0.1", port, path }, (res) => {
                res.setEncoding("utf8");
                res.on("data", (chunk) => (body += chunk));
                res.on("end", () => resolve(body));
                setTimeout(() => {
                    req.destroy();
                    resolve(body);
                }, ms);
            });
            req.on("error", (err) => (body ? resolve(body) : reject(err)));
            req.end();
        });
    }

    it("writes keep-alive comments on an idle event stream, between whole events", async () => {
        for (const path of ["/object", "/message", "/flat-array", "/set-header"]) {
            const body = await read(path, 140);
            const keepAlives = body.split(": keepalive\n\n").length - 1;
            assert.ok(keepAlives >= 2, `${path}: ${JSON.stringify(body)}`);
            // Every block is either a comment or a whole event.
            for (const block of body.split("\n\n").filter(Boolean)) assert.ok(block === ": keepalive" || /^(event: \w+\n)?data: /.test(block), `${path}: ${block}`);
        }
    });

    it("leaves other responses alone", async () => {
        assert.equal(await read("/json", 300), "{}");
    });

    it("stops the timer when the client disconnects", async () => {
        await read("/object", 60);
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(activeKeepAlives(), 0);
    });

    it("writes nothing extra when turned off", async () => {
        keepSseStreamsAlive(0);
        try {
            assert.equal(await read("/object", 120), "event: message\ndata: {\"a\":1}\n\n");
        } finally {
            keepSseStreamsAlive(30);
        }
    });
});
