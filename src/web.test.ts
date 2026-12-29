import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir, readFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { Hono } from "hono";
import { LocalVault } from "./vault-local.js";
import { readScopedVault } from "./vault-readscope.js";
import { parseReadFolders } from "./read-scope.js";
import { SearchIndex } from "./search.js";
import { parseWriteFolders, type WriteScope } from "./write-scope.js";
import { mountWebUI, signSession, verifySession, SESSION_COOKIE } from "./web.js";

const PASSWORD = "s3cret";
const BASE = "https://vault.example.com";

async function setup(opts: { readOnly?: boolean; writeFolders?: WriteScope } = {}) {
    const dir = await mkdtemp(join(tmpdir(), "web-test-"));
    await mkdir(join(dir, "Projects"), { recursive: true });
    await writeFile(join(dir, "Home.md"), "# Home\nSee [[Projects/Plan]] #start\n");
    await writeFile(join(dir, "Projects", "Plan.md"), "# Plan\n- [ ] step\n");
    const vault = new LocalVault(dir);
    await vault.init();
    const index = new SearchIndex();
    for (const n of await vault.listNotesWithMtime()) index.update(n.path, (await vault.readNote(n.path))!, n.mtime);
    index.state = "ready";
    const app = new Hono();
    mountWebUI(app, {
        vault,
        searchIndex: index,
        vaultName: "Test",
        password: PASSWORD,
        baseUrl: BASE,
        readOnly: opts.readOnly ?? false,
        writeFolders: opts.writeFolders ?? null,
    });
    const cookie = `${SESSION_COOKIE}=${signSession(PASSWORD, Date.now() + 60_000)}`;
    const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
        app.request(`${BASE}${path}`, {
            method,
            headers: {
                cookie,
                "x-obsidian-web": "1",
                origin: BASE,
                ...(body ? { "content-type": "application/json" } : {}),
                ...headers,
            },
            body: body ? JSON.stringify(body) : undefined,
        });
    return { app, dir, call, index };
}

test("session cookies verify only with the right password and before expiry", () => {
    const now = 1_000_000;
    const v = signSession(PASSWORD, now + 10);
    assert.equal(verifySession(PASSWORD, v, now), true);
    assert.equal(verifySession("other", v, now), false);
    assert.equal(verifySession(PASSWORD, v, now + 11), false);
    assert.equal(verifySession(PASSWORD, `${now + 99999}.${v.split(".")[1]}`, now), false, "expiry is signed");
    assert.equal(verifySession(PASSWORD, undefined, now), false);
    assert.equal(verifySession(PASSWORD, "garbage", now), false);
});

test("API requires a session", async () => {
    const { app } = await setup();
    const res = await app.request(`${BASE}/web/api/notes`);
    assert.equal(res.status, 401);
    const page = await app.request(`${BASE}/web/`);
    assert.match(await page.text(), /type="password"/);
});

test("login sets a Secure, HttpOnly, SameSite=Strict cookie only for the right password", async () => {
    const { app } = await setup();
    const form = (pw: string) =>
        app.request(`${BASE}/web/login`, { method: "POST", body: new URLSearchParams({ password: pw }) });
    const bad = await form("nope");
    assert.equal(bad.status, 401);
    assert.equal(bad.headers.get("set-cookie"), null);
    const ok = await form(PASSWORD);
    assert.equal(ok.status, 303);
    const sc = ok.headers.get("set-cookie") ?? "";
    assert.match(sc, /HttpOnly/);
    assert.match(sc, /SameSite=Strict/);
    assert.match(sc, /Secure/);
});

test("list, read with backlinks, search", async () => {
    const { call } = await setup();
    const list = await (await call("GET", "/web/api/notes")).json();
    assert.deepEqual(list.notes.map((n: any) => n.path).sort(), ["Home.md", "Projects/Plan.md"]);
    const note = await (await call("GET", "/web/api/note?path=Projects%2FPlan.md")).json();
    assert.equal(note.content, "# Plan\n- [ ] step\n");
    assert.deepEqual(note.backlinks, ["Home.md"]);
    const hits = await (await call("GET", "/web/api/search?q=step")).json();
    assert.deepEqual(hits.hits.map((h: any) => h.path), ["Projects/Plan.md"]);
    const tagged = await (await call("GET", "/web/api/search?tag=start")).json();
    assert.deepEqual(tagged.hits.map((h: any) => h.path), ["Home.md"]);
});

test("write with expectedMtime detects conflicts; create refuses existing notes", async () => {
    const { call, dir } = await setup();
    const note = await (await call("GET", "/web/api/note?path=Home.md")).json();
    const stale = await call("PUT", "/web/api/note", { path: "Home.md", content: "x", expectedMtime: note.mtime - 1000 });
    assert.equal(stale.status, 409);
    const ok = await call("PUT", "/web/api/note", { path: "Home.md", content: "new", expectedMtime: note.mtime });
    assert.equal(ok.status, 200);
    assert.equal(await readFile(join(dir, "Home.md"), "utf-8"), "new");
    const dup = await call("PUT", "/web/api/note", { path: "Home.md", content: "", create: true });
    assert.equal(dup.status, 409);
    const created = await call("PUT", "/web/api/note", { path: "New/Idea.md", content: "hi", create: true });
    assert.equal(created.status, 200);
});

test("mutations need the custom header and a same-origin Origin", async () => {
    const { call } = await setup();
    const noHeader = await call("PUT", "/web/api/note", { path: "Home.md", content: "x" }, { "x-obsidian-web": "" });
    assert.equal(noHeader.status, 403);
    const evil = await call("PUT", "/web/api/note", { path: "Home.md", content: "x" }, { origin: "https://evil.example" });
    assert.equal(evil.status, 403);
});

test("invalid paths, READ_ONLY and WRITE_FOLDERS are enforced", async () => {
    const { call } = await setup({ writeFolders: parseWriteFolders("Projects,Inbox:create") });
    assert.equal((await call("GET", "/web/api/note?path=..%2Fetc.md")).status, 400);
    assert.equal((await call("GET", "/web/api/note?path=.obsidian%2Fx.md")).status, 400);
    assert.equal((await call("PUT", "/web/api/note", { path: "Home.md", content: "x" })).status, 403);
    assert.equal((await call("PUT", "/web/api/note", { path: "Projects/Plan.md", content: "x" })).status, 200);
    assert.equal((await call("PUT", "/web/api/note", { path: "Inbox/New.md", content: "hi", create: true })).status, 200);
    assert.equal((await call("PUT", "/web/api/note", { path: "Inbox/New.md", content: "edit" })).status, 403);
    assert.equal((await call("DELETE", "/web/api/note?path=Inbox%2FNew.md")).status, 403);
    const ro = await setup({ readOnly: true });
    assert.equal((await ro.call("DELETE", "/web/api/note?path=Home.md")).status, 403);
    const note = await (await ro.call("GET", "/web/api/note?path=Home.md")).json();
    assert.equal(note.writable, false);
});

test("move updates the index", async () => {
    const { call, index } = await setup();
    const res = await call("POST", "/web/api/move", { from: "Home.md", to: "Archive/Home.md" });
    assert.equal(res.status, 200);
    assert.deepEqual(index.listPaths(), ["Archive/Home.md", "Projects/Plan.md"]);
});

test("static assets are served with a strict CSP", async () => {
    const { app } = await setup();
    for (const name of ["app.js", "style.css", "marked.js", "purify.js"]) {
        const res = await app.request(`${BASE}/web/assets/${name}`);
        assert.equal(res.status, 200, name);
        assert.match(res.headers.get("content-security-policy") ?? "", /script-src 'self'/);
    }
    assert.equal((await app.request(`${BASE}/web/assets/..%2Fpackage.json`)).status, 404);
});

test("READ_FOLDERS hides notes from web UI reads and writes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "web-readscope-test-"));
    await mkdir(join(dir, "Projects"), { recursive: true });
    await mkdir(join(dir, "Private"), { recursive: true });
    await writeFile(join(dir, "Projects", "Plan.md"), "# Plan\n");
    await writeFile(join(dir, "Private", "Secret.md"), "# Secret\n");
    const readScope = parseReadFolders("Projects");
    const local = new LocalVault(dir);
    await local.init();
    const vault = readScopedVault(local, readScope);
    const index = new SearchIndex();
    for (const n of await vault.listNotesWithMtime()) index.update(n.path, (await vault.readNote(n.path))!, n.mtime);
    index.state = "ready";
    const app = new Hono();
    mountWebUI(app, { vault, searchIndex: index, vaultName: "Test", password: PASSWORD, baseUrl: BASE, readOnly: false, writeFolders: null });
    const cookie = `${SESSION_COOKIE}=${signSession(PASSWORD, Date.now() + 60_000)}`;
    const headers = { cookie, "x-obsidian-web": "1", origin: BASE, "content-type": "application/json" };
    const list = await (await app.request(`${BASE}/web/api/notes`, { headers })).json();
    assert.deepEqual(list.notes.map((n: any) => n.path), ["Projects/Plan.md"]);
    assert.equal((await app.request(`${BASE}/web/api/note?path=Private%2FSecret.md`, { headers })).status, 404);
    assert.equal(
        (await app.request(`${BASE}/web/api/note`, { method: "PUT", headers, body: JSON.stringify({ path: "Private/Secret.md", content: "x" }) })).status,
        403,
    );
});

test("WEB_HOSTNAME serves only /web and redirects /, blocking /open and OAuth paths", async () => {
    const dir = await mkdtemp(join(tmpdir(), "web-host-test-"));
    const vault = new LocalVault(dir);
    await vault.init();
    const index = new SearchIndex();
    index.state = "ready";
    const app = new Hono();
    mountWebUI(app, {
        vault,
        searchIndex: index,
        vaultName: "Test",
        password: PASSWORD,
        baseUrl: BASE,
        webHostname: "notes.example.com",
        readOnly: false,
        writeFolders: null,
    });
    app.get("/open", (c) => c.text("open page"));
    app.get("/.well-known/oauth-protected-resource", (c) => c.text("oauth"));

    const root = await app.request("https://notes.example.com/", { headers: { host: "notes.example.com" } });
    assert.equal(root.status, 302);
    assert.equal(root.headers.get("location"), "/web/");
    assert.equal((await app.request("https://notes.example.com/open", { headers: { host: "notes.example.com" } })).status, 404);
    assert.equal((await app.request("https://notes.example.com/.well-known/oauth-protected-resource", { headers: { host: "notes.example.com" } })).status, 404);
    assert.equal((await app.request("https://vault.example.com/open", { headers: { host: "vault.example.com" } })).status, 200);
});
