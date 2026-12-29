import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { gateListener, needsGate } from "./request-gate.js";

describe("needsGate", () => {
    it("covers the routes mcp-proxy serves, or reads, before authenticate", () => {
        for (const [method, url] of [
            ["GET", "/mcp"],
            ["DELETE", "/mcp"],
            ["POST", "/mcp"],
            ["GET", "/mcp?x=1"],
            ["GET", "/x/../mcp"],
            ["POST", "/messages?sessionId=abc"],
            ["POST", "/messages/../mcp?sessionId=abc"],
        ]) assert.equal(needsGate(method, url, "/mcp"), true, `${method} ${url}`);
    });
    it("leaves routes with their own checks alone", () => {
        for (const [method, url] of [
            ["GET", "/sse"],
            ["OPTIONS", "/mcp"],
            ["GET", "/.well-known/oauth-protected-resource/mcp"],
            ["GET", "/oauth/authorize"],
            ["POST", "/oauth/token"],
            ["PUT", "/attachments/upload/abc"],
        ]) assert.equal(needsGate(method, url, "/mcp"), false, `${method} ${url}`);
    });
});

describe("gateListener", () => {
    let served = 0;
    const server = http.createServer(gateListener((_req, res) => { served++; res.end("served"); }, async (req) => {
        if (req.headers.authorization !== "Bearer good") throw new Response("Unauthorized", { status: 401, headers: { "WWW-Authenticate": "Bearer x" } });
    }, "/mcp", 300));
    const base = new Promise<string>((r) => server.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
    after(() => server.close());

    it("answers with the thrown Response and never reaches the listener", async () => {
        const res = await fetch(`${await base}/mcp`, { headers: { origin: "https://app.example.com" } });
        assert.equal(res.status, 401);
        assert.equal(res.headers.get("www-authenticate"), "Bearer x");
        assert.equal(res.headers.get("access-control-allow-origin"), "*");
        assert.equal(await res.text(), "Unauthorized");
        assert.equal(served, 0);
    });
    it("passes an authorized request, and routes it doesn't gate", async () => {
        assert.equal(await (await fetch(`${await base}/mcp`, { headers: { authorization: "Bearer good" } })).text(), "served");
        assert.equal(await (await fetch(`${await base}/ping`)).text(), "served");
    });
    it("answers a client that sends its whole body before reading, then closes", async () => {
        const url = `${await base}/mcp`;
        const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
            const body = Buffer.alloc(4 * 1024 * 1024);
            const req = http.request(url, { method: "POST", headers: { "Content-Length": body.length } }, resolve);
            req.on("error", reject);
            req.end(body);
        });
        assert.equal(res.statusCode, 401);
        assert.equal(res.headers.connection, "close");
        res.resume();
    });
    it("disconnects a client that keeps streaming its body", async () => {
        const { port } = new URL(await base);
        const started = Date.now();
        let head = "";
        await new Promise<void>((resolve) => {
            const socket = net.connect(Number(port), "127.0.0.1", () => {
                socket.write("POST /mcp HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n");
                const pump = setInterval(() => socket.writable ? socket.write("400\r\n" + " ".repeat(1024) + "\r\n") : clearInterval(pump), 5);
                socket.on("close", () => { clearInterval(pump); resolve(); });
            });
            socket.on("data", (d) => { head += d; });
            socket.on("error", () => {});
        });
        assert.match(head, /^HTTP\/1\.1 401/);
        assert.ok(Date.now() - started < 5000, `closed after ${Date.now() - started} ms`);
    });
});
