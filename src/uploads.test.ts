import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { Hono } from "hono";
import { UploadRegistry, mountAttachmentUpload, readBodyLimited, BodyTooLargeError, UPLOAD_ROUTE_PREFIX } from "./uploads.js";
import { memoryAttachments } from "./attachment-test-fixtures.js";

function setup(opts: { now?: () => number } = {}) {
    const registry = new UploadRegistry({ ttlMs: 1000, maxPending: 3, now: opts.now });
    const { vault, files } = memoryAttachments();
    const app = new Hono();
    mountAttachmentUpload(app, { registry, vault });
    const put = (token: string, body: BodyInit | null, headers: Record<string, string> = {}) =>
        app.request(`${UPLOAD_ROUTE_PREFIX}${token}`, { method: "PUT", body, headers, duplex: "half" } as RequestInit);
    return { registry, files, put, app };
}

const bytes = (n: number) => new Uint8Array(Array.from({ length: n }, (_, i) => i % 256));

/** A body sent in chunks of the given sizes, cycling, `total` bytes in all; calls onEnd before it closes. */
const chunked = (total: number, sizes: number[], onEnd?: () => void) => {
    const data = bytes(total);
    let at = 0, i = 0;
    return {
        data,
        body: new ReadableStream<Uint8Array>({
            pull(ctrl) {
                if (at >= total) { onEnd?.(); ctrl.close(); return; }
                const n = Math.min(sizes[i++ % sizes.length], total - at);
                ctrl.enqueue(data.slice(at, at + n));
                at += n;
            },
        }),
    };
};

describe("UploadRegistry", () => {
    it("issues unguessable single-use tokens", () => {
        const r = new UploadRegistry();
        const a = r.create({ path: "a.png", overwrite: false, maxBytes: 10 });
        const b = r.create({ path: "a.png", overwrite: false, maxBytes: 10 });
        assert.notEqual(a.token, b.token);
        assert.ok(a.token.length >= 43);
        assert.equal(r.take(a.token)?.path, "a.png");
        assert.equal(r.take(a.token), null);
    });

    it("expires handles", () => {
        let now = 0;
        const r = new UploadRegistry({ ttlMs: 100, now: () => now });
        const h = r.create({ path: "a.png", overwrite: false, maxBytes: 10 });
        now = 100;
        assert.equal(r.take(h.token), null);
    });

    it("caps pending handles, and expired ones free their slot", () => {
        let now = 0;
        const r = new UploadRegistry({ ttlMs: 100, maxPending: 2, now: () => now });
        r.create({ path: "a.png", overwrite: false, maxBytes: 1 });
        r.create({ path: "b.png", overwrite: false, maxBytes: 1 });
        assert.throws(() => r.create({ path: "c.png", overwrite: false, maxBytes: 1 }), /Too many pending uploads/);
        now = 200;
        assert.doesNotThrow(() => r.create({ path: "c.png", overwrite: false, maxBytes: 1 }));
        assert.equal(r.pending, 1);
    });

    it("counts taken handles against the cap until they are released", () => {
        const r = new UploadRegistry({ maxPending: 2 });
        const a = r.create({ path: "a.png", overwrite: false, maxBytes: 1 });
        const b = r.create({ path: "b.png", overwrite: false, maxBytes: 1 });
        assert.ok(r.take(a.token));
        assert.ok(r.take(b.token));
        assert.throws(() => r.create({ path: "c.png", overwrite: false, maxBytes: 1 }), /Too many pending uploads/);
        r.release();
        assert.doesNotThrow(() => r.create({ path: "c.png", overwrite: false, maxBytes: 1 }));
    });

    it("does not count a token that was unknown or expired", () => {
        let now = 0;
        const r = new UploadRegistry({ ttlMs: 100, maxPending: 1, now: () => now });
        const h = r.create({ path: "a.png", overwrite: false, maxBytes: 1 });
        now = 100;
        assert.equal(r.take(h.token), null);
        assert.equal(r.take("nope"), null);
        assert.doesNotThrow(() => r.create({ path: "b.png", overwrite: false, maxBytes: 1 }));
    });
});

describe("readBodyLimited", () => {
    it("reads a whole body under the limit", async () => {
        const body = new Response(bytes(10)).body;
        assert.deepEqual(await readBodyLimited(body, 10), bytes(10));
    });

    it("stops past the limit", async () => {
        const body = new Response(bytes(11)).body;
        await assert.rejects(() => readBodyLimited(body, 10), BodyTooLargeError);
    });

    it("accepts a body of exactly the limit, one byte per chunk, and rejects one byte more", async () => {
        const exact = chunked(1000, [1]);
        assert.deepEqual(await readBodyLimited(exact.body, 1000), exact.data);
        await assert.rejects(() => readBodyLimited(chunked(1001, [1]).body, 1000), BodyTooLargeError);
    });

    it("keeps multi-MB bodies byte-exact across uneven chunks", async () => {
        const { body, data } = chunked(5 * 1024 * 1024 + 7, [1, 3, 65536, 100_000, 17]);
        const out = await readBodyLimited(body, 20 * 1024 * 1024);
        assert.equal(out.byteLength, data.byteLength);
        assert.ok(Buffer.from(out.buffer, out.byteOffset, out.byteLength).equals(data));
        assert.equal(out.buffer.byteLength, out.byteLength, "no spare capacity is handed out");
    });

    it("does not keep an object per chunk", async () => {
        // Holding 256 Ki one-byte chunks retains some 60 MB; one growing buffer stays near the body size.
        setFlagsFromString("--expose-gc");
        const gc = runInNewContext("gc") as () => void;
        const limit = 256 * 1024;
        const used = () => {
            gc();
            const m = process.memoryUsage();
            return m.heapUsed + m.arrayBuffers;
        };
        let grown = 0;
        const { body } = chunked(limit, [1], () => { grown = used() - before; });
        const before = used();
        await readBodyLimited(body, limit);
        assert.ok(grown < 32 * limit, `memory grew by ${grown} bytes for a ${limit}-byte body`);
    });
});

describe("upload route", () => {
    it("writes a multi-MB body sent in small chunks byte-exact", async () => {
        const { registry, files, put } = setup();
        const size = 3 * 1024 * 1024 + 1;
        const { body, data } = chunked(size, [1, 4096, 4096, 4096]);
        const h = registry.create({ path: "big.png", overwrite: false, expectedSize: size, maxBytes: 20 * 1024 * 1024 });
        const res = await put(h.token, body);
        assert.equal(res.status, 201);
        assert.deepEqual(files.get("big.png")?.data, data);
    });

    it("writes the raw bytes to the handle's path and returns the embed", async () => {
        const { registry, files, put } = setup();
        const h = registry.create({ path: "Attachments/s.png", overwrite: false, maxBytes: 100 });
        const res = await put(h.token, bytes(50));
        assert.equal(res.status, 201);
        assert.deepEqual(await res.json(), { path: "Attachments/s.png", size: 50, embed: "![[Attachments/s.png]]" });
        assert.deepEqual(files.get("Attachments/s.png")?.data, bytes(50));
    });

    it("accepts PUT only, and a POST leaves the token usable", async () => {
        const { registry, app, files, put } = setup();
        const h = registry.create({ path: "a.png", overwrite: false, maxBytes: 100 });
        const res = await app.request(`${UPLOAD_ROUTE_PREFIX}${h.token}`, { method: "POST", body: bytes(3) });
        assert.equal(res.status, 404);
        assert.equal(files.size, 0);
        assert.equal((await put(h.token, bytes(3))).status, 201);
    });

    it("returns a generic 500 and reports the backend error to onError", async () => {
        const registry = new UploadRegistry();
        const errors: Array<[string, unknown]> = [];
        const vault = { writeAttachment: async () => { throw new Error("connect ECONNREFUSED http://admin:secret@couchdb.internal:5984"); } } as any;
        const app = new Hono();
        mountAttachmentUpload(app, { registry, vault, onError: (path, err) => errors.push([path, err]) });
        const h = registry.create({ path: "a.png", overwrite: false, maxBytes: 100 });
        const res = await app.request(`${UPLOAD_ROUTE_PREFIX}${h.token}`, { method: "PUT", body: bytes(3), duplex: "half" } as RequestInit);
        assert.equal(res.status, 500);
        const body = await res.text();
        assert.ok(!body.includes("couchdb.internal") && !body.includes("ECONNREFUSED"), body);
        assert.deepEqual(JSON.parse(body), { error: "Failed to write attachment: a.png" });
        assert.equal(errors.length, 1);
        assert.equal(errors[0][0], "a.png");
        assert.match((errors[0][1] as Error).message, /ECONNREFUSED/);
    });

    it("rejects unknown and reused tokens", async () => {
        const { registry, put } = setup();
        assert.equal((await put("nope", bytes(1))).status, 404);
        const h = registry.create({ path: "a.png", overwrite: false, maxBytes: 100 });
        assert.equal((await put(h.token, bytes(1))).status, 201);
        assert.equal((await put(h.token, bytes(1))).status, 404);
    });

    it("rejects expired tokens", async () => {
        let now = 0;
        const { registry, put, files } = setup({ now: () => now });
        const h = registry.create({ path: "a.png", overwrite: false, maxBytes: 100 });
        now = 5000;
        assert.equal((await put(h.token, bytes(1))).status, 404);
        assert.equal(files.size, 0);
    });

    it("rejects bodies over the limit, by header or by stream", async () => {
        const { registry, put, files } = setup();
        const h1 = registry.create({ path: "a.png", overwrite: false, maxBytes: 10 });
        // app.request doesn't add Content-Length the way fetch does, so set it.
        assert.equal((await put(h1.token, bytes(11), { "content-length": "11" })).status, 413);
        // A chunked stream with no content-length is cut off while reading.
        const h2 = registry.create({ path: "b.png", overwrite: false, maxBytes: 10 });
        const stream = new ReadableStream<Uint8Array>({
            start(c) { c.enqueue(bytes(6)); c.enqueue(bytes(6)); c.close(); },
        });
        assert.equal((await put(h2.token, stream)).status, 413);
        assert.equal(files.size, 0);
    });

    it("keeps the URL usable after a 413 from the header, but not once the body was read", async () => {
        const { registry, put, files } = setup();
        const h = registry.create({ path: "a.png", overwrite: false, maxBytes: 10 });
        assert.equal((await put(h.token, bytes(11), { "content-length": "11" })).status, 413);
        assert.equal((await put(h.token, bytes(5))).status, 201, "retry with a smaller file");
        assert.equal(files.get("a.png")?.data.byteLength, 5);
        assert.equal((await put(h.token, bytes(5))).status, 404, "then used up");

        const s = registry.create({ path: "s.png", overwrite: false, maxBytes: 10 });
        const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes(6)); c.enqueue(bytes(6)); c.close(); } });
        assert.equal((await put(s.token, stream)).status, 413);
        assert.equal((await put(s.token, bytes(5))).status, 404, "a body cut off while reading uses the URL up");
    });

    it("rejects an empty body and a size mismatch", async () => {
        const { registry, put, files } = setup();
        const h1 = registry.create({ path: "a.png", overwrite: false, maxBytes: 10 });
        assert.equal((await put(h1.token, null)).status, 400);
        const h2 = registry.create({ path: "a.png", overwrite: false, maxBytes: 10, expectedSize: 5 });
        assert.equal((await put(h2.token, bytes(4))).status, 400);
        assert.equal(files.size, 0);
    });

    it("refuses to overwrite unless the handle allows it", async () => {
        const { registry, put, files } = setup();
        const first = registry.create({ path: "a.png", overwrite: false, maxBytes: 10 });
        const second = registry.create({ path: "a.png", overwrite: false, maxBytes: 10 });
        assert.equal((await put(first.token, bytes(2))).status, 201);
        assert.equal((await put(second.token, bytes(3))).status, 409);
        assert.equal(files.get("a.png")?.data.byteLength, 2);
        const replace = registry.create({ path: "a.png", overwrite: true, maxBytes: 10 });
        assert.equal((await put(replace.token, bytes(3))).status, 201);
        assert.equal(files.get("a.png")?.data.byteLength, 3);
    });

    it("holds a slot while the body streams, and frees it when the upload ends", async () => {
        const { registry, put } = setup();
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({ start: (c) => { controller = c; } });
        const h = registry.create({ path: "slow.png", overwrite: false, maxBytes: 100 });
        const pending = put(h.token, body);
        controller.enqueue(bytes(5));
        registry.create({ path: "b.png", overwrite: false, maxBytes: 1 });
        // maxPending is 3: one in flight plus two pending.
        registry.create({ path: "c.png", overwrite: false, maxBytes: 1 });
        await new Promise((r) => setImmediate(r));
        assert.throws(() => registry.create({ path: "d.png", overwrite: false, maxBytes: 1 }), /Too many pending uploads/);
        controller.close();
        assert.equal((await pending).status, 201);
        assert.doesNotThrow(() => registry.create({ path: "d.png", overwrite: false, maxBytes: 1 }));
    });

    it("frees the slot when the upload fails", async () => {
        const { registry, put } = setup();
        for (let i = 0; i < 3; i++) {
            const h = registry.create({ path: `f${i}.png`, overwrite: false, maxBytes: 4 });
            assert.equal((await put(h.token, bytes(5))).status, 413);
        }
        assert.equal(registry.pending, 0);
        for (let i = 0; i < 3; i++) registry.create({ path: `g${i}.png`, overwrite: false, maxBytes: 1 });
    });
});
