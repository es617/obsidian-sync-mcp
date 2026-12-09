import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { BoundedEventStore, SessionReaper, UnboundEventStore, bindSessionEventStore, isStreamableHttpTransport, parseSessionIdleTimeout, type ReapableSession } from "./session-lifecycle.js";

const msg = (id: number, text = "x") => ({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });

describe("BoundedEventStore", () => {
    it("caps the number of events, evicting the oldest", async () => {
        const pool = new BoundedEventStore({ maxEvents: 3, maxBytes: 1 << 20 });
        const view = pool.forSession();
        const ids: string[] = [];
        for (let i = 0; i < 10; i++) ids.push(await view.storeEvent("s", msg(i)));
        assert.equal(pool.size, 3);
        const sent: string[] = [];
        await view.replayEventsAfter(ids[0], { send: async (id) => { sent.push(id); } });
        assert.deepEqual(sent, ids.slice(7));
    });

    it("caps the UTF-8 bytes, evicting the oldest", async () => {
        const pool = new BoundedEventStore({ maxEvents: 1000, maxBytes: 10_000 });
        const view = pool.forSession();
        for (let i = 0; i < 50; i++) await view.storeEvent("s", msg(i, "y".repeat(1000)));
        assert.ok(pool.bytes <= 10_000, `bytes ${pool.bytes}`);
        assert.ok(pool.size >= 9 && pool.size <= 10, `size ${pool.size}`);
    });

    it("counts multibyte text in UTF-8 bytes, not UTF-16 code units", async () => {
        const pool = new BoundedEventStore({ maxEvents: 1000, maxBytes: 1 << 20 });
        const text = "\u00f1".repeat(100) + "\u{1F600}".repeat(100); // 2 bytes each, 4 bytes (2 code units) each
        const message = msg(1, text);
        await pool.forSession().storeEvent("s", message);
        assert.equal(pool.bytes, Buffer.byteLength(JSON.stringify(message), "utf8"));
        assert.equal(pool.bytes - JSON.stringify(message).length, 100 + 200, "100 x (2-1) + 100 x (4-2) more than .length");
    });

    it("never keeps a single event larger than the byte cap", async () => {
        const pool = new BoundedEventStore({ maxEvents: 10, maxBytes: 100 });
        const view = pool.forSession();
        await view.storeEvent("s", msg(1));
        const big = await view.storeEvent("s", msg(2, "z".repeat(500)));
        assert.equal(pool.size, 1, "the small event is not evicted by a refused big one");
        let sent = 0;
        await view.replayEventsAfter(big, { send: async () => { sent++; } });
        assert.equal(sent, 0);
    });

    it("replays only later events of the same stream", async () => {
        const view = new BoundedEventStore({ maxEvents: 100, maxBytes: 1 << 20 }).forSession();
        const a1 = await view.storeEvent("a", msg(1));
        await view.storeEvent("b", msg(2));
        const a3 = await view.storeEvent("a", msg(3));
        const a4 = await view.storeEvent("a", msg(4));
        const sent: string[] = [];
        const stream = await view.replayEventsAfter(a1, { send: async (id) => { sent.push(id); } });
        assert.equal(stream, "a");
        assert.deepEqual(sent, [a3, a4]);
    });

    it("replays a session only its own events, even on the shared standalone stream id", async () => {
        const pool = new BoundedEventStore({ maxEvents: 100, maxBytes: 1 << 20 });
        const a = pool.forSession();
        const b = pool.forSession();
        const b1 = await b.storeEvent("_GET_stream", msg(1, "b-first"));
        await a.storeEvent("_GET_stream", msg(2, "a-private"));
        const b3 = await b.storeEvent("_GET_stream", msg(3, "b-missed"));
        const sentB: string[] = [];
        await b.replayEventsAfter(b1, { send: async (id, m) => { sentB.push(id); assert.doesNotMatch(JSON.stringify(m), /a-private/); } });
        assert.deepEqual(sentB, [b3], "positive control: B gets its own missed event, and only that");
        let sentA = 0;
        assert.equal(await a.replayEventsAfter(b1, { send: async () => { sentA++; } }), "", "A presenting B's id is treated as unknown");
        assert.equal(sentA, 0);
    });

    it("answers a resumed standalone stream with an empty stream id, a POST stream with its own", async () => {
        const view = new BoundedEventStore({ maxEvents: 100, maxBytes: 1 << 20 }).forSession();
        const g = await view.storeEvent("_GET_stream", msg(1));
        const p = await view.storeEvent("3f0c2a4e-uuid", msg(2));
        assert.equal(await view.replayEventsAfter(g, { send: async () => {} }), "", "a stale '_GET_stream' mapping would 409 every later plain GET");
        assert.equal(await view.replayEventsAfter(p, { send: async () => {} }), "3f0c2a4e-uuid");
    });

    it("an evicted id still resolves to its stream and replays what is left of it", async () => {
        const pool = new BoundedEventStore({ maxEvents: 2, maxBytes: 1 << 20 });
        const view = pool.forSession();
        const first = await view.storeEvent("post-stream", msg(1));
        await view.storeEvent("post-stream", msg(2));
        await view.storeEvent("other", msg(3));
        const a4 = await view.storeEvent("post-stream", msg(4));
        assert.equal(pool.size, 2);
        const sent: string[] = [];
        assert.equal(await view.replayEventsAfter(first, { send: async (id) => { sent.push(id); } }), "post-stream");
        assert.deepEqual(sent, [a4], "the evicted msg 2 is gone; msg 4 is replayed");
    });

    it("refuses ids it never issued", async () => {
        const view = new BoundedEventStore({ maxEvents: 10, maxBytes: 1 << 20 }).forSession();
        const real = await view.storeEvent("a", msg(1));
        const key = real.split("_")[1];
        let sent = 0;
        for (const bogus of ["nope", "a_", "_0000000001", `a_${key}_zzzzzzzzzz`, `a_${key}_00000000001`, `a_${key}_0000000000`, "a_0000000001", "_GET_stream_0000000001"]) {
            assert.equal(await view.replayEventsAfter(bogus, { send: async () => { sent++; } }), "", bogus);
        }
        assert.equal(sent, 0);
    });

    it("names no stream the session has nothing stored on, whatever the id's stream part says", async () => {
        // The SDK maps the resumed response under the returned id and never
        // unmaps it: a client-chosen stream part returned as-is would grow
        // that map by one entry per GET.
        const view = new BoundedEventStore({ maxEvents: 10, maxBytes: 1 << 20 }).forSession();
        const real = await view.storeEvent("3f0c2a4e-1111-4222-8333-444455556666", msg(1));
        const key = real.split("_").at(-2)!;
        let sent = 0;
        for (const forged of [`junk123_${key}_0000000001`, `9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d_${key}_0000000001`]) {
            assert.equal(await view.replayEventsAfter(forged, { send: async () => { sent++; } }), "", forged);
        }
        assert.equal(sent, 0);
        assert.equal(await view.replayEventsAfter(real, { send: async () => {} }), "3f0c2a4e-1111-4222-8333-444455556666", "positive control: its own stored stream");
    });

    it("keys event ids per session at random: no id predicts another session's, and a foreign or guessed key replays nothing", async () => {
        const pool = new BoundedEventStore({ maxEvents: 100, maxBytes: 1 << 20 });
        const a = pool.forSession();
        const b = pool.forSession();
        const parts = (id: string) => /^(.*)_([^_]+)_([^_]+)$/.exec(id)!.slice(1);
        const a1 = await a.storeEvent("_GET_stream", msg(1, "a-first"));
        const b1 = await b.storeEvent("_GET_stream", msg(10, "b-private"));
        for (let i = 0; i < 4; i++) await b.storeEvent("_GET_stream", msg(11 + i, "b-private"));
        const a2 = await a.storeEvent("_GET_stream", msg(2, "a-second"));
        const [, keyA, seqA2] = parts(a2);
        const [, keyB] = parts(b1);
        assert.match(keyA, /^[0-9a-f]{32}$/, "128 random bits");
        assert.notEqual(keyA, keyB);
        // What a counter key would make of A's: the next session's key.
        const neighbour = (parseInt(keyA.slice(-8), 36) + 1).toString(36).padStart(8, "0");
        assert.notEqual(keyB.slice(-8), neighbour, "B's key is not A's plus one");
        assert.equal(seqA2, "0000000002", "A's second event is its #2, whatever B stored in between");

        const replayed = async (view: typeof a, id: string) => {
            const got: string[] = [];
            await view.replayEventsAfter(id, { send: async (_id, m) => { got.push(JSON.stringify(m)); } });
            return got;
        };
        assert.equal((await replayed(a, a1)).length, 1, "positive control: A resumes its own stream");
        assert.equal((await replayed(b, b1)).length, 4, "positive control: B resumes its own stream");
        const attempts: Array<[string, typeof a, string]> = [
            ["A, with B's key", a, `_GET_stream_${keyB}_0000000001`],
            ["B, with A's key", b, `_GET_stream_${keyA}_0000000001`],
        ];
        // Counter-style keys (the first sessions' keys under a counter, and
        // A's "neighbour") and the extremes of the key space.
        for (const k of ["00000001", "00000002", neighbour, "0".repeat(32), "f".repeat(32)]) {
            attempts.push([`A, guessing ${k}`, a, `_GET_stream_${k}_0000000001`], [`B, guessing ${k}`, b, `_GET_stream_${k}_0000000001`]);
        }
        for (const [what, view, id] of attempts) assert.deepEqual(await replayed(view, id), [], what);
    });

    it("has no getStreamIdForEventId, so the SDK skips its never-cleared 409 conflict check", () => {
        const view = new BoundedEventStore({ maxEvents: 10, maxBytes: 1 << 20 }).forSession();
        assert.equal("getStreamIdForEventId" in view, false);
        assert.equal("getStreamIdForEventId" in new UnboundEventStore(), false);
    });
});

describe("UnboundEventStore and bindSessionEventStore", () => {
    it("the unbound store keeps nothing, issues no ids, and reports its use", async () => {
        let uses = 0;
        const unbound = new UnboundEventStore(() => { uses++; });
        assert.equal(await unbound.storeEvent(), "");
        assert.equal(await unbound.replayEventsAfter(), "");
        assert.equal(uses, 2);
    });

    it("binds a view only into the expected transport shape holding the unbound store", () => {
        const unbound = new UnboundEventStore();
        const view = new BoundedEventStore({ maxEvents: 10, maxBytes: 1 << 20 }).forSession();
        const transport = { _webStandardTransport: { _eventStore: unbound as unknown } };
        assert.equal(bindSessionEventStore(transport, unbound, view), true);
        assert.equal(transport._webStandardTransport._eventStore, view);
        assert.equal(bindSessionEventStore(transport, unbound, view), false, "already bound: not rebound");
        assert.equal(bindSessionEventStore({ _eventStore: unbound }, unbound, view), false, "other shape");
        assert.equal(bindSessionEventStore(undefined, unbound, view), false);
    });
});

describe("parseSessionIdleTimeout", () => {
    it("is off (0) when unset or empty, so no session is closed for being idle unless asked", () => {
        assert.equal(parseSessionIdleTimeout(undefined), 0);
        assert.equal(parseSessionIdleTimeout(""), 0);
        assert.equal(parseSessionIdleTimeout("  "), 0);
    });

    it("takes a non-negative integer and refuses anything else", () => {
        assert.equal(parseSessionIdleTimeout("0"), 0);
        assert.equal(parseSessionIdleTimeout("3600"), 3600);
        for (const bad of ["-1", "1.5", "abc", "1e400"]) assert.throws(() => parseSessionIdleTimeout(bad), /non-negative integer/, bad);
    });
});

function fakeSessions(ids: string[]) {
    const open = new Set(ids);
    const closed: string[] = [];
    const refs = new Map<string, object>();
    const sessions = (): ReapableSession[] => [...open].map((id) => ({
        ref: refs.get(id) ?? refs.set(id, {}).get(id)!,
        sessionId: id,
        close: async () => { open.delete(id); closed.push(id); },
    }));
    return { open, closed, sessions };
}

describe("SessionReaper", () => {
    it("closes a session idle past the timeout and keeps an active one", async () => {
        let now = 0;
        const { open, closed, sessions } = fakeSessions(["idle", "busy"]);
        const reaper = new SessionReaper({ idleMs: 1000, pendingGraceMs: 500, sessions, now: () => now });
        assert.deepEqual(await reaper.sweep(), { idle: 0, uninitialized: 0 }, "first sighting starts the clock");
        now = 900;
        reaper.touch("busy");
        now = 1500;
        assert.equal((await reaper.sweep()).idle, 1);
        assert.deepEqual(closed, ["idle"]);
        assert.deepEqual([...open], ["busy"]);
        now = 2000;
        assert.equal((await reaper.sweep()).idle, 1, "busy goes idle once its touches stop");
        assert.equal(open.size, 0);
        assert.equal(reaper.tracked, 0);
    });

    it("does not track ids it never saw as a session", async () => {
        const { sessions } = fakeSessions([]);
        const reaper = new SessionReaper({ idleMs: 1000, pendingGraceMs: 500, sessions, now: () => 0 });
        for (let i = 0; i < 100; i++) reaper.touch(`bogus-${i}`);
        reaper.touch(undefined);
        reaper.touch(["x", "y"]);
        assert.equal(reaper.tracked, 0);
    });

    it("forgets sessions that closed on their own (client DELETE)", async () => {
        let now = 0;
        const { open, sessions } = fakeSessions(["a", "b"]);
        const reaper = new SessionReaper({ idleMs: 1000, pendingGraceMs: 500, sessions, now: () => now });
        await reaper.sweep();
        assert.equal(reaper.tracked, 2);
        open.delete("a");
        now = 10;
        await reaper.sweep();
        assert.equal(reaper.tracked, 1);
    });

    it("survives a failing close and retries after another idle period", async () => {
        let now = 0;
        let attempts = 0;
        const flaky = {};
        const sessions = (): ReapableSession[] => [
            { ref: flaky, sessionId: "flaky", close: async () => { attempts++; throw new Error("close failed"); } },
        ];
        const reaper = new SessionReaper({ idleMs: 1000, pendingGraceMs: 500, sessions, now: () => now });
        await reaper.sweep();
        now = 2000;
        assert.equal((await reaper.sweep()).idle, 1);
        assert.equal(attempts, 1);
        now = 2500;
        assert.equal((await reaper.sweep()).idle, 0, "a failed close restarts its idle clock");
        now = 4000;
        assert.equal((await reaper.sweep()).idle, 1);
        assert.equal(attempts, 2);
    });

    it("closes a session that never got an id after the grace period, not before", async () => {
        let now = 0;
        const listed = new Set<object>();
        const rejected = {};
        const initializing = {};
        let initializingId: string | undefined;
        const closed: object[] = [];
        const entry = (ref: object, id?: string): ReapableSession => ({ ref, sessionId: id, close: async () => { closed.push(ref); listed.delete(ref); } });
        listed.add(rejected);
        listed.add(initializing);
        const sessions = () => [...listed].map((ref) => entry(ref, ref === initializing ? initializingId : undefined));
        const reaper = new SessionReaper({ idleMs: Infinity, pendingGraceMs: 60_000, sessions, now: () => now });
        assert.deepEqual(await reaper.sweep(), { idle: 0, uninitialized: 0 });
        assert.equal(reaper.tracked, 2);
        now = 30_000;
        initializingId = "late-id"; // its initialize completed: tracked by id from now on
        assert.deepEqual(await reaper.sweep(), { idle: 0, uninitialized: 0 });
        now = 60_001;
        assert.deepEqual(await reaper.sweep(), { idle: 0, uninitialized: 1 });
        assert.deepEqual(closed, [rejected]);
        now = 10_000_000;
        assert.deepEqual(await reaper.sweep(), { idle: 0, uninitialized: 0 }, "idleMs Infinity never closes an initialized session");
        assert.equal(reaper.tracked, 1);
    });

    it("never closes an idle-exempt session (legacy /sse) for being idle, but still closes an id-less one", async () => {
        let now = 0;
        const closed: string[] = [];
        const sse = {};
        const rejected = {};
        const plain = {};
        const listed = new Set<object>([sse, rejected, plain]);
        const sessions = (): ReapableSession[] => [...listed].map((ref) => {
            const name = ref === sse ? "sse" : ref === rejected ? "rejected" : "plain";
            return {
                ref,
                sessionId: ref === rejected ? undefined : name,
                idleExempt: ref !== plain,
                close: async () => { closed.push(name); listed.delete(ref); },
            };
        });
        const reaper = new SessionReaper({ idleMs: 1000, pendingGraceMs: 500, sessions, now: () => now });
        await reaper.sweep();
        now = 10_000;
        assert.deepEqual(await reaper.sweep(), { idle: 1, uninitialized: 1 });
        assert.deepEqual(closed.sort(), ["plain", "rejected"], "the exempt flag does not shield an id-less session");
        now = 100_000;
        assert.deepEqual(await reaper.sweep(), { idle: 0, uninitialized: 0 });
        assert.deepEqual([...listed], [sse]);
        assert.equal(reaper.tracked, 0, "an exempt session is not tracked");
    });

    it("recognises the streamable-HTTP transport by the shape it binds the event store to", () => {
        assert.equal(isStreamableHttpTransport({ _webStandardTransport: { _eventStore: undefined } }), true);
        assert.equal(isStreamableHttpTransport({ _endpoint: "/messages", handlePostMessage() {} }), false, "SSEServerTransport");
        assert.equal(isStreamableHttpTransport(undefined), false);
    });

    it("forgets an id-less session that disappeared on its own", async () => {
        let now = 0;
        const listed = new Set<object>([{}, {}, {}]);
        const sessions = () => [...listed].map((ref): ReapableSession => ({ ref, close: async () => { throw new Error("must not be closed"); } }));
        const reaper = new SessionReaper({ idleMs: 1000, pendingGraceMs: 500, sessions, now: () => now });
        await reaper.sweep();
        assert.equal(reaper.tracked, 3);
        listed.clear();
        now = 10_000;
        assert.deepEqual(await reaper.sweep(), { idle: 0, uninitialized: 0 });
        assert.equal(reaper.tracked, 0);
    });
});
