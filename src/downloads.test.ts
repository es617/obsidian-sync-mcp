import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { DownloadRegistry, mountAttachmentDownload, DOWNLOAD_ROUTE_PREFIX } from "./downloads.js";
import { memoryAttachments } from "./attachment-test-fixtures.js";

function setup(opts: { now?: () => number; maxBytes?: number } = {}) {
    const registry = new DownloadRegistry({ ttlMs: 1000, maxPending: 3, now: opts.now });
    const { vault, files } = memoryAttachments();
    const app = new Hono();
    const errors: string[] = [];
    mountAttachmentDownload(app, { registry, vault, maxBytes: opts.maxBytes ?? 100, onError: (path) => errors.push(path) });
    const get = (token: string, method = "GET") => app.request(`${DOWNLOAD_ROUTE_PREFIX}${token}`, { method });
    return { registry, files, get, app, vault, errors };
}

const bytes = (n: number) => new Uint8Array(Array.from({ length: n }, (_, i) => i % 256));

describe("DownloadRegistry", () => {
    it("issues unguessable single-use tokens", () => {
        const r = new DownloadRegistry();
        const a = r.create("a.pdf");
        const b = r.create("a.pdf");
        assert.notEqual(a.token, b.token);
        assert.match(a.token, /^[A-Za-z0-9_-]{43}$/);
        assert.equal(r.take(a.token)?.path, "a.pdf");
        assert.equal(r.take(a.token), null);
    });

    it("expires handles", () => {
        let now = 0;
        const r = new DownloadRegistry({ ttlMs: 100, now: () => now });
        const h = r.create("a.pdf");
        now = 100;
        assert.equal(r.take(h.token), null);
    });

    it("caps pending handles, and expired ones free their slot", () => {
        let now = 0;
        const r = new DownloadRegistry({ ttlMs: 100, maxPending: 2, now: () => now });
        r.create("a.pdf");
        r.create("b.pdf");
        assert.throws(() => r.create("c.pdf"), /Too many pending downloads/);
        now = 200;
        assert.doesNotThrow(() => r.create("c.pdf"));
    });
});

describe("download route", () => {
    it("serves the exact bytes once, as an attachment that is never rendered or cached", async () => {
        const { registry, files, get } = setup();
        files.set("Docs/Q1 report.pdf", { data: bytes(50), ctime: 1, mtime: 1 });
        const { token } = registry.create("Docs/Q1 report.pdf");
        const resp = await get(token);
        assert.equal(resp.status, 200);
        assert.deepEqual(new Uint8Array(await resp.arrayBuffer()), bytes(50));
        assert.equal(resp.headers.get("content-type"), "application/pdf");
        assert.equal(resp.headers.get("content-disposition"), "attachment; filename*=UTF-8''Q1%20report.pdf");
        assert.equal(resp.headers.get("cache-control"), "no-store");
        assert.equal(resp.headers.get("x-content-type-options"), "nosniff");
        assert.match(resp.headers.get("content-security-policy") ?? "", /sandbox/);
        assert.equal((await get(token)).status, 404, "the URL works once");
    });

    it("refuses unknown and expired tokens", async () => {
        let now = 0;
        const { registry, files, get } = setup({ now: () => now });
        files.set("a.png", { data: bytes(5), ctime: 1, mtime: 1 });
        assert.equal((await get("x".repeat(43))).status, 404);
        const { token } = registry.create("a.png");
        now = 1000;
        assert.equal((await get(token)).status, 404);
    });

    it("answers HEAD without using up the URL", async () => {
        const { registry, files, get } = setup();
        files.set("a.png", { data: bytes(5), ctime: 1, mtime: 1 });
        const { token } = registry.create("a.png");
        const head = await get(token, "HEAD");
        assert.equal(head.status, 405);
        assert.equal(head.headers.get("allow"), "GET");
        assert.equal((await get(token)).status, 200);
    });

    it("refuses a file over the limit, a file deleted since, and a failed read", async () => {
        const { registry, files, get, vault, errors } = setup({ maxBytes: 10 });
        files.set("big.mp4", { data: bytes(11), ctime: 1, mtime: 1 });
        assert.equal((await get(registry.create("big.mp4").token)).status, 413);
        assert.equal((await get(registry.create("gone.png").token)).status, 404);
        files.set("a.png", { data: bytes(5), ctime: 1, mtime: 1 });
        vault.readAttachment = async () => {
            throw new Error("couchdb://secret-host is down");
        };
        const resp = await get(registry.create("a.png").token);
        assert.equal(resp.status, 500);
        assert.doesNotMatch(await resp.text(), /secret-host/);
        assert.deepEqual(errors, ["a.png"]);
    });
});
