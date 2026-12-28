/**
 * Session memory against the built server, local mode (no CouchDB needed).
 *
 * Run: npm run test:session-lifecycle   (builds first)
 *
 * Replays a scripted client (a cron job, a curl script) that opens a session,
 * makes about 125 tool calls (mostly read_note) and exits WITHOUT the DELETE
 * that ends a session. Without a bound, every such session stays open for the
 * life of the process and mcp-proxy's per-session event store keeps every
 * response it sent, so the heap grows by the bytes of every response.
 *
 * Scenarios (each prints PASS or FAIL; the run exits 1 on any FAIL):
 *   abandoned  20 abandoned sessions, idle timeout at its default (off):
 *              heap after GC grows by less than 3 MiB (the event store is
 *              bounded and shared).
 *   one-session 20 runs in one live session, default timeout: same bound.
 *   idle-off   default timeout: the server says sessions are not closed for
 *              being idle; 200 sessions that make one call and exit
 *              without DELETE stay in memory, at less than
 *              IDLE_OFF_MAX_KIB each after GC (their responses go to the
 *              capped store); none is reaped, and the first of them still
 *              answers 200 at the end.
 *   reaped     MCP_SESSION_IDLE_TIMEOUT_SECONDS=2: a session idle for 5 s
 *              answers 404, a session that keeps calling stays open, and a
 *              new session works.
 *   resume     a client on protocol 2025-11-25 reconnects (GET with
 *              Last-Event-ID) using the priming event id of an earlier
 *              response, after enough traffic to evict that event from the
 *              bounded store: the reconnect still gets 200 (not 400).
 *   isolation  two sessions share the store and the SDK's "_GET_stream" id:
 *              B's GET reconnect with its own Last-Event-ID replays B's own
 *              missed roots/list#2 (positive control) and nothing of A's.
 *   regets     three GET reconnects with Last-Event-ID and then a plain GET
 *              on one session, each after the previous one dropped: all 200
 *              (a store with getStreamIdForEventId turns on the SDK's
 *              conflict check, which gives 200/409/409/409).
 *   rejected   300 initialize requests the transport rejects (406, Accept
 *              without text/event-stream) leave sessions with no id; with
 *              MCP_SESSION_IDLE_TIMEOUT_SECONDS=2 they are all closed and the
 *              heap after GC grows by less than 2 MiB (about 26 KiB each when
 *              they leaked).
 *   unauth     requests that fail authentication but carry a valid session
 *              id do not keep that session open: it is reaped (404).
 *   sse        MCP_SESSION_IDLE_TIMEOUT_SECONDS=2: a legacy /sse session that
 *              POSTs to /messages every 450 ms stays open (all 202; 400
 *              means the idle reaper closed it while busy); once its
 *              GET closes, its next POST is 400 and it leaves the list (an
 *              idle /mcp session is then reaped: 404, "0 open").
 *   junkstream 2000 GETs whose Last-Event-ID has the session's own key and an
 *              issued sequence but a made-up stream part: heap after GC grows
 *              by less than 2 MiB (about 2 KB each if each stayed mapped).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const AUTH = randomBytes(24).toString("hex");
const NOTES = 105;
const RUNS = 20;
const MAX_GROWTH_MIB = 3;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function noteBody(i: number, run: number): string {
    // ~16 KB, a long note.
    const para = `Line about service ${i} in run ${run}. `.repeat(48);
    return `---\ntype: reference\ntags: [docs, topic${i % 5}]\n---\n# Note ${i}\n\n` + Array.from({ length: 10 }, () => para).join("\n\n") + "\n";
}

interface Server { proc: ChildProcess; logs: string; dir: string; url: string; probe: string }

/** `env` is added to this process's environment, minus MCP_SESSION_IDLE_TIMEOUT_SECONDS: a scenario that wants the idle reaper sets it. */
async function startServer(port: number, env: Record<string, string>): Promise<Server> {
    const dir = await mkdtemp(join(tmpdir(), "session-e2e-"));
    const vaultPath = join(dir, "vault");
    await mkdir(join(vaultPath, "notes"), { recursive: true });
    await mkdir(join(vaultPath, "index"), { recursive: true });
    for (let i = 0; i < NOTES; i++) await writeFile(join(vaultPath, "notes", `n${i}.md`), noteBody(i, 0));
    for (let m = 0; m < 10; m++) await writeFile(join(vaultPath, "index", `m${m}.md`), noteBody(m, 0));
    const probe = join(dir, "heap.json");
    const inherited: Record<string, string | undefined> = { ...process.env };
    delete inherited.MCP_SESSION_IDLE_TIMEOUT_SECONDS;
    const server: Server = {
        proc: spawn("node", ["--expose-gc", "--import", "./test/heap-probe.mjs", "dist/main.js"], {
            env: {
                ...inherited, PORT: String(port), HOST: "127.0.0.1", MCP_AUTH_TOKEN: AUTH,
                VAULT_PATH: vaultPath, VAULT_NAME: "SessionVault", DATA_DIR: join(dir, "data"), HEAP_PROBE_FILE: probe, ...env,
            },
            stdio: "pipe",
        }),
        logs: "", dir, url: `http://127.0.0.1:${port}/mcp`, probe,
    };
    server.proc.stdout?.on("data", (d) => { server.logs += d.toString(); });
    server.proc.stderr?.on("data", (d) => { server.logs += d.toString(); });
    const start = Date.now();
    while (Date.now() - start < 30000) {
        if (server.proc.exitCode !== null) throw new Error(`server exited:\n${server.logs}`);
        try {
            const s = new Session(server.url);
            await s.init();
            await s.close();
            // The index is built in the background; list_notes needs it.
            if (!(await new Session(server.url).initAnd((x) => x.call("list_notes", { folder: "notes", limit: 100000 }))).includes(" Index: ")) return server;
        } catch { /* not ready */ }
        await sleep(250);
    }
    throw new Error(`server did not start:\n${server.logs}`);
}

async function stopServer(server: Server): Promise<void> {
    server.proc.kill("SIGKILL");
    await sleep(200);
    await rm(server.dir, { recursive: true, force: true });
}

async function heapMiB(server: Server): Promise<number> {
    if (existsSync(server.probe)) rmSync(server.probe);
    server.proc.kill("SIGUSR2");
    for (let i = 0; i < 300 && !existsSync(server.probe); i++) await sleep(50);
    await sleep(100);
    return JSON.parse(readFileSync(server.probe, "utf8")).heapUsed / 1048576;
}

class Session {
    sid = "";
    private rid = 0;
    async post(body: unknown): Promise<{ status: number; text: string }> {
        const headers: Record<string, string> = {
            Authorization: `Bearer ${AUTH}`, "Content-Type": "application/json",
            Accept: "application/json, text/event-stream", "MCP-Protocol-Version": this.protocol,
        };
        if (this.sid) headers["Mcp-Session-Id"] = this.sid;
        const r = await fetch(this.url, { method: "POST", headers, body: JSON.stringify(body) });
        const text = await r.text();
        if (!this.sid) this.sid = r.headers.get("mcp-session-id") ?? "";
        return { status: r.status, text };
    }
    constructor(private url: string, private protocol = "2025-06-18") {}
    headers(): Record<string, string> {
        const h: Record<string, string> = { Authorization: `Bearer ${AUTH}`, "MCP-Protocol-Version": this.protocol };
        if (this.sid) h["Mcp-Session-Id"] = this.sid;
        return h;
    }
    async initialize(capabilities: Record<string, unknown> = {}): Promise<void> {
        const r = await this.post({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: this.protocol, capabilities, clientInfo: { name: "scripted-client", version: "1" } } });
        if (r.status !== 200) throw new Error(`initialize: HTTP ${r.status}`);
    }
    async init(capabilities: Record<string, unknown> = {}): Promise<void> {
        await this.initialize(capabilities);
        await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
    }
    async initAnd<T>(fn: (s: Session) => Promise<T>): Promise<T> {
        await this.init();
        try { return await fn(this); } finally { await this.close(); }
    }
    async callRaw(name: string, args: Record<string, unknown>): Promise<{ status: number; text: string }> {
        return this.post({ jsonrpc: "2.0", id: ++this.rid, method: "tools/call", params: { name, arguments: args } });
    }
    async call(name: string, args: Record<string, unknown>): Promise<string> {
        const id = this.rid + 1;
        const r = await this.callRaw(name, args);
        if (r.status !== 200) throw new Error(`${name}: HTTP ${r.status}`);
        const lines = r.text.startsWith("{") ? [r.text] : r.text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter((l) => l !== "");
        const msg = lines.map((l) => JSON.parse(l)).find((m) => m.id === id);
        if (!msg || msg.error || msg.result?.isError) throw new Error(`${name}: ${JSON.stringify(msg).slice(0, 300)}`);
        return msg.result.content[0].text;
    }
    async close(): Promise<void> {
        await fetch(this.url, { method: "DELETE", headers: { Authorization: `Bearer ${AUTH}`, "Mcp-Session-Id": this.sid, "MCP-Protocol-Version": "2025-06-18" } });
    }
}

/** One scripted-client run: list, read every note, write and read back four, list by tag and the index folder. */
async function scriptedRun(s: Session, run: number): Promise<void> {
    await s.call("list_notes", { folder: "notes", limit: 100000 });
    for (let i = 0; i < NOTES; i++) await s.call("read_note", { path: `notes/n${i}.md` });
    for (let k = 0; k < 4; k++) {
        const i = (run * 4 + k) % NOTES;
        await s.call("write_note", { path: `notes/n${i}.md`, content: noteBody(i, run) });
        await s.call("read_note", { path: `notes/n${i}.md` });
    }
    for (let t = 0; t < 5; t++) await s.call("list_notes", { tag: `topic${t}`, limit: 100000 });
    await s.call("list_notes", { folder: "index", limit: 100000 });
}

let failures = 0;
function report(name: string, ok: boolean, detail: string): void {
    console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
    if (!ok) failures++;
}

async function growthScenario(name: string, port: number, oneSession: boolean): Promise<void> {
    const server = await startServer(port, {});
    try {
        let shared: Session | undefined;
        const session = async () => {
            if (oneSession) {
                if (!shared) { shared = new Session(server.url); await shared.init(); }
                return shared;
            }
            const s = new Session(server.url);
            await s.init();
            return s; // abandoned: no DELETE, like a script that just exits
        };
        // Warm-up: JIT, caches, and a bounded store filling to its cap.
        for (let r = 0; r < 10; r++) await scriptedRun(await session(), r);
        const before = await heapMiB(server);
        for (let r = 10; r < 10 + RUNS; r++) await scriptedRun(await session(), r);
        const after = await heapMiB(server);
        const growth = after - before;
        report(name, growth < MAX_GROWTH_MIB, `heap after GC ${before.toFixed(1)} -> ${after.toFixed(1)} MiB over ${RUNS} runs (+${growth.toFixed(2)}, limit ${MAX_GROWTH_MIB})`);
    } finally {
        await stopServer(server);
    }
}

const IDLE_OFF_SESSIONS = 200;
const IDLE_OFF_MAX_KIB = 40;

async function idleOffScenario(port: number): Promise<void> {
    const server = await startServer(port, {});
    try {
        const banner = /MCP sessions are not closed for being idle/.test(server.logs);
        const first = new Session(server.url);
        await first.init();
        await first.call("read_note", { path: "notes/n0.md" });
        // A client that makes one call and exits without DELETE.
        const oneCall = async (i: number) => {
            const s = new Session(server.url);
            await s.init();
            await s.call("read_note", { path: `notes/n${i % NOTES}.md` });
        };
        // Warm-up: JIT, caches, and the bounded store filling to its cap.
        for (let i = 0; i < 1100; i++) await first.call("read_note", { path: `notes/n${i % NOTES}.md` });
        for (let i = 0; i < 20; i++) await oneCall(i);
        const before = await heapMiB(server);
        for (let i = 0; i < IDLE_OFF_SESSIONS; i++) await oneCall(i);
        const after = await heapMiB(server);
        const perSessionKiB = ((after - before) * 1024) / IDLE_OFF_SESSIONS;
        const firstStatus = (await first.callRaw("read_note", { path: "notes/n1.md" })).status;
        const reaped = /Closed \d+ MCP sessions? idle/.test(server.logs);
        const ok = banner && !reaped && firstStatus === 200 && perSessionKiB < IDLE_OFF_MAX_KIB;
        report("idle-off", ok, `default timeout: startup says sessions are not closed for being idle: ${banner}; ${IDLE_OFF_SESSIONS} one-call sessions left open: heap after GC ${before.toFixed(1)} -> ${after.toFixed(1)} MiB (${perSessionKiB.toFixed(1)} KiB per session, limit ${IDLE_OFF_MAX_KIB}); idle-reap log line: ${reaped} (want false); first session afterwards: HTTP ${firstStatus} (want 200)`);
    } finally {
        await stopServer(server);
    }
}

async function reapScenario(port: number): Promise<void> {
    const server = await startServer(port, { MCP_SESSION_IDLE_TIMEOUT_SECONDS: "2" });
    try {
        const idle = new Session(server.url);
        await idle.init();
        await idle.call("read_note", { path: "notes/n0.md" });
        const busy = new Session(server.url);
        await busy.init();
        for (let i = 0; i < 10; i++) {
            await busy.call("read_note", { path: "notes/n1.md" });
            await sleep(500);
        }
        const idleStatus = (await idle.callRaw("read_note", { path: "notes/n0.md" })).status;
        let busyOk = true;
        try { await busy.call("read_note", { path: "notes/n1.md" }); } catch { busyOk = false; }
        const fresh = new Session(server.url);
        let freshOk = true;
        try { await fresh.initAnd((s) => s.call("read_note", { path: "notes/n2.md" })); } catch { freshOk = false; }
        report("reaped", idleStatus === 404 && busyOk && freshOk, `idle session after 5 s: HTTP ${idleStatus} (want 404); active session still served: ${busyOk}; new session works: ${freshOk}`);
    } finally {
        await stopServer(server);
    }
}

/** Opens the standalone GET stream and returns its HTTP status and the first event id it carries. */
async function openGetStream(s: Session, url: string, lastEventId?: string): Promise<{ status: number; eventId?: string; body: string }> {
    const ctrl = new AbortController();
    const headers = { ...s.headers(), Accept: "text/event-stream", ...(lastEventId ? { "Last-Event-ID": lastEventId } : {}) };
    const r = await fetch(url, { method: "GET", headers, signal: ctrl.signal });
    if (r.status !== 200 || !r.headers.get("content-type")?.includes("text/event-stream")) {
        const body = await r.text();
        return { status: r.status, body };
    }
    let text = "";
    const reader = r.body!.getReader();
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline && !/^id: /m.test(text)) {
        const chunk = await Promise.race([reader.read(), sleep(250).then(() => null)]);
        if (chunk && !chunk.done) text += new TextDecoder().decode(chunk.value);
        if (chunk?.done) break;
    }
    ctrl.abort();
    await reader.cancel().catch(() => {});
    return { status: r.status, eventId: text.match(/^id: (.+)$/m)?.[1], body: "" };
}

async function resumeScenario(port: number): Promise<void> {
    const server = await startServer(port, {});
    try {
        const s = new Session(server.url, "2025-11-25");
        await s.init();
        // On 2025-11-25 every POST response stream starts with a priming event
        // whose id a client keeps for resumption; most real reconnects use
        // ids of the standalone stream, which this server only fills with
        // notifications, but the store path is the same.
        const primed = (await s.callRaw("read_note", { path: "notes/n0.md" })).text.match(/^id: (.+)$/m)?.[1];
        if (!primed) {
            report("resume", false, "no priming event id on a 2025-11-25 POST response");
            return;
        }
        // Each call stores a priming event and a response: 1200 events > the 1000 cap.
        for (let i = 0; i < 600; i++) await s.call("read_note", { path: `notes/n${i % NOTES}.md` });
        const again = await openGetStream(s, server.url, primed);
        report("resume", again.status === 200, `reconnect with an evicted Last-Event-ID: HTTP ${again.status}${again.body ? ` ${again.body.slice(0, 120)}` : ""} (want 200)`);
    } finally {
        await stopServer(server);
    }
}

type GetResult = { status: number; ids: string[]; messages: Array<Record<string, unknown>>; body: string };

/** Open the standalone GET stream; once the headers are in, `read(ms)` reads it for `ms` and drops it. */
async function openGet(s: Session, url: string, lastEventId?: string): Promise<{ status: number; read: (ms: number) => Promise<GetResult> }> {
    const ctrl = new AbortController();
    const headers = { ...s.headers(), Accept: "text/event-stream", ...(lastEventId ? { "Last-Event-ID": lastEventId } : {}) };
    const r = await fetch(url, { method: "GET", headers, signal: ctrl.signal });
    if (r.status !== 200) {
        const body = await r.text();
        return { status: r.status, read: async () => ({ status: r.status, ids: [], messages: [], body }) };
    }
    return {
        status: r.status,
        read: async (ms) => {
            let text = "";
            const reader = r.body!.getReader();
            const deadline = Date.now() + ms;
            // One read in flight at a time: a read that lost the race to the
            // timer still resolves later, and its chunk must not be dropped.
            let pending: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
            while (Date.now() < deadline) {
                pending ??= reader.read();
                const chunk = await Promise.race([pending, sleep(100).then(() => null)]);
                if (!chunk) continue;
                pending = undefined;
                if (chunk.done) break;
                text += new TextDecoder().decode(chunk.value);
            }
            ctrl.abort();
            await reader.cancel().catch(() => {});
            const ids = [...text.matchAll(/^id: (.+)$/gm)].map((m) => m[1]);
            const messages = [...text.matchAll(/^data: (.+)$/gm)].map((m) => JSON.parse(m[1]) as Record<string, unknown>);
            return { status: r.status, ids, messages, body: "" };
        },
    };
}

async function readGetStream(s: Session, url: string, ms: number, lastEventId?: string): Promise<GetResult> {
    return (await openGet(s, url, lastEventId)).read(ms);
}

const ROOTS = { roots: { listChanged: true } };

const ROOTS_CHANGED = { jsonrpc: "2.0", method: "notifications/roots/list_changed" };

/**
 * Initialize with roots, then receive one server-initiated message live on the
 * GET stream: FastMCP answers notifications/roots/list_changed with a
 * roots/list request on the standalone stream (roots/list#1; #0 went out at
 * connect, on its own timer, before any GET was open). Returns its event id.
 */
async function initWithLiveGet(s: Session, url: string): Promise<string | undefined> {
    await s.init(ROOTS);
    await sleep(1500);
    const live = await openGet(s, url);
    const reading = live.read(1000);
    await s.post(ROOTS_CHANGED);
    const got = await reading;
    return got.messages.some((m) => m.method === "roots/list" && m.id === 1) ? got.ids.at(-1) : undefined;
}

async function isolationScenario(port: number): Promise<void> {
    const server = await startServer(port, {});
    try {
        const b = new Session(server.url);
        const last = await initWithLiveGet(b, server.url);
        if (!last) { report("isolation", false, "B's live GET carried no event"); return; }
        // B's GET stream is down. B's roots change again: the server's
        // roots/list#2 goes to B's standalone stream, stored only.
        await b.post(ROOTS_CHANGED);
        // A, another client, gets its own roots/list#0 and #1 on its own standalone stream.
        const a = new Session(server.url);
        await a.init(ROOTS);
        await a.post(ROOTS_CHANGED);
        await sleep(1500);
        const re = await readGetStream(b, server.url, 1000, last);
        const got = re.messages.map((m) => `${m.method}#${m.id}`);
        const ok = re.status === 200 && got.length === 1 && got[0] === "roots/list#2";
        report("isolation", ok, `B reconnect with its own Last-Event-ID: HTTP ${re.status}, replayed ${JSON.stringify(got)} (want exactly ["roots/list#2"], B's own missed request; A's roots/list#0 and #1 must not appear)`);
    } finally {
        await stopServer(server);
    }
}

async function regetsScenario(port: number): Promise<void> {
    const server = await startServer(port, {});
    try {
        const b = new Session(server.url);
        const last = await initWithLiveGet(b, server.url);
        if (!last) { report("regets", false, "the live GET carried no event"); return; }
        const statuses: number[] = [];
        for (let i = 0; i < 3; i++) statuses.push((await readGetStream(b, server.url, 500, last)).status);
        statuses.push((await readGetStream(b, server.url, 500)).status);
        report("regets", statuses.every((x) => x === 200), `3 reconnects with Last-Event-ID then a plain GET: ${statuses.join("/")} (want 200/200/200/200)`);
    } finally {
        await stopServer(server);
    }
}

async function rejectedInitScenario(port: number): Promise<void> {
    const N = 300;
    const server = await startServer(port, { MCP_SESSION_IDLE_TIMEOUT_SECONDS: "2" });
    try {
        const init = { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bad", version: "1" } } };
        await sleep(3000);
        const before = await heapMiB(server);
        const statuses: Record<number, number> = {};
        for (let i = 0; i < N; i++) {
            const r = await fetch(server.url, {
                method: "POST",
                headers: { Authorization: `Bearer ${AUTH}`, "Content-Type": "application/json", Accept: "application/json", "MCP-Protocol-Version": "2025-06-18" },
                body: JSON.stringify(init),
            });
            await r.text();
            statuses[r.status] = (statuses[r.status] ?? 0) + 1;
        }
        await sleep(8000);
        const after = await heapMiB(server);
        const closed = [...server.logs.matchAll(/Closed (\d+) MCP sessions? whose initialize was rejected/g)].reduce((n, m) => n + Number(m[1]), 0);
        const growth = after - before;
        report("rejected", statuses[406] === N && closed >= N && growth < 2, `${N} rejected initialize ${JSON.stringify(statuses)}; closed ${closed} id-less sessions (want >= ${N}); heap after GC ${before.toFixed(1)} -> ${after.toFixed(1)} MiB (+${growth.toFixed(2)}, limit 2)`);
    } finally {
        await stopServer(server);
    }
}

async function unauthTouchScenario(port: number): Promise<void> {
    const server = await startServer(port, { MCP_SESSION_IDLE_TIMEOUT_SECONDS: "2" });
    try {
        const s = new Session(server.url);
        await s.init();
        const bad: number[] = [];
        for (let i = 0; i < 12; i++) {
            const r = await fetch(server.url, {
                method: "POST",
                // No Authorization header: a wrong Bearer token would trip the
                // static-token lockout (GHSA-pvcr-c8hh-6qh3) after 5 tries.
                headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18", "Mcp-Session-Id": s.sid },
                body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list" }),
            });
            await r.text();
            bad.push(r.status);
            await sleep(450);
        }
        const status = (await s.callRaw("read_note", { path: "notes/n0.md" })).status;
        report("unauth", bad.every((x) => x === 401) && status === 404, `12 unauthenticated POSTs with the session id over 5.4 s: ${[...new Set(bad)].join(",")}; then an authenticated call: HTTP ${status} (want 404: the session was reaped)`);
    } finally {
        await stopServer(server);
    }
}

async function junkStreamScenario(port: number): Promise<void> {
    const N = 2000;
    const server = await startServer(port, {});
    try {
        const s = new Session(server.url);
        await s.init();
        // Any event id of its own gives the session's key and an issued sequence.
        const own = /^id: (.+)$/m.exec((await s.post({ jsonrpc: "2.0", id: 1, method: "tools/list" })).text)?.[1] ?? "";
        const key = /_([0-9a-f]{32})_[0-9a-z]{10}$/.exec(own)?.[1];
        if (!key) { report("junkstream", false, `no own event id in the tools/list response (${own || "none"})`); return; }
        await sleep(500);
        const before = await heapMiB(server);
        const statuses: Record<number, number> = {};
        for (let i = 0; i < N; i++) {
            const lei = i % 2 ? `junk${i}_${key}_0000000001` : `${crypto.randomUUID()}_${key}_0000000001`;
            const r = await readGetStream(s, server.url, 0, lei);
            statuses[r.status] = (statuses[r.status] ?? 0) + 1;
        }
        await sleep(1000);
        const after = await heapMiB(server);
        const plain = (await readGetStream(s, server.url, 200)).status;
        const growth = after - before;
        report("junkstream", statuses[200] === N && plain === 200 && growth < 2, `${N} GETs whose Last-Event-ID carries the session's own key and an issued sequence under a made-up stream (junk<n>, fresh UUIDs) ${JSON.stringify(statuses)}; heap after GC ${before.toFixed(1)} -> ${after.toFixed(1)} MiB (+${growth.toFixed(2)}, limit 2; about 2 KB each when every one stayed mapped); plain GET afterwards HTTP ${plain}`);
    } finally {
        await stopServer(server);
    }
}

async function sseScenario(port: number): Promise<void> {
    const server = await startServer(port, { MCP_SESSION_IDLE_TIMEOUT_SECONDS: "2" });
    const base = server.url.replace(/\/mcp$/, "");
    const ctrl = new AbortController();
    try {
        const r = await fetch(`${base}/sse`, { headers: { Accept: "text/event-stream", Authorization: `Bearer ${AUTH}` }, signal: ctrl.signal });
        const reader = r.body!.getReader();
        let text = "";
        const deadline = Date.now() + 5000;
        while (!/sessionId=/.test(text) && Date.now() < deadline) {
            const chunk = await reader.read();
            if (chunk.done) break;
            text += new TextDecoder().decode(chunk.value);
        }
        const endpoint = /data: (\/messages\?sessionId=\S+)/.exec(text)?.[1];
        if (r.status !== 200 || !endpoint) { report("sse", false, `GET /sse: HTTP ${r.status}, no endpoint event`); return; }
        // Legacy /sse: POST /messages needs the token too (request-gate.ts), but isn't counted as activity.
        const send = async (body: unknown) => (await fetch(base + endpoint, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${AUTH}` }, body: JSON.stringify(body) })).status;
        const statuses = [await send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "sse", version: "1" } } })];
        await send({ jsonrpc: "2.0", method: "notifications/initialized" });
        for (let i = 0; i < 14; i++) { statuses.push(await send({ jsonrpc: "2.0", id: 10 + i, method: "tools/list" })); await sleep(450); }
        const idleReaped = /Closed \d+ MCP sessions? idle/.test(server.logs);
        // The exemption removes the reaper as this session's bound, so its GET
        // closing must end it: the next POST is refused and it leaves the list.
        ctrl.abort();
        await sleep(300);
        const afterClose = await send({ jsonrpc: "2.0", id: 99, method: "tools/list" });
        // Control: a streamable-HTTP session idle for the same span is still
        // reaped, and the reap line counts what is left open (want 0).
        const idle = new Session(server.url);
        await idle.init();
        await sleep(5000);
        const idleStatus = (await idle.callRaw("read_note", { path: "notes/n0.md" })).status;
        const reapLine = /Closed \d+ MCP sessions? idle[^\n]*/.exec(server.logs)?.[0] ?? "none";
        const ok = statuses.every((x) => x === 202) && !idleReaped && afterClose === 400 && idleStatus === 404 && /\(0 open\)/.test(reapLine);
        report("sse", ok, `active /sse session, a POST /messages every 450 ms for 6.3 s, timeout 2 s: ${statuses.join(",")} (want all 202; 400 = reaped); idle-reap log line during it: ${idleReaped}; POST after its GET closed: HTTP ${afterClose} (want 400); control: an idle /mcp session afterwards answers HTTP ${idleStatus} (want 404), reap line "${reapLine}" (want 0 open)`);
    } finally {
        ctrl.abort();
        await stopServer(server);
    }
}

await sseScenario(9909);
await junkStreamScenario(9910);
await isolationScenario(9905);
await regetsScenario(9906);
await unauthTouchScenario(9907);
await rejectedInitScenario(9908);
await resumeScenario(9904);
await idleOffScenario(9911);
await growthScenario("abandoned", 9901, false);
await growthScenario("one-session", 9902, true);
await reapScenario(9903);
if (failures > 0) {
    console.log(`${failures} scenario(s) failed`);
    process.exit(1);
}
console.log("all scenarios passed");
