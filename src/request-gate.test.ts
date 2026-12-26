import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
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
    }, "/mcp"));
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
});
