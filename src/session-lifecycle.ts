// Bounds the memory an MCP streamable-HTTP session can hold.
//
// Without this, every session keeps its transport, its FastMCPSession and a
// private InMemoryEventStore (mcp-proxy's default) that stores every message
// the server sends, for as long as the session lives. Nothing ends a session
// except a client DELETE, and curl-style clients never send one: each run of
// such a client leaves a session behind holding every response it received.
// The heap grows with response bytes until the process dies.
//
// Two independent bounds:
// - BoundedEventStore: one pool for all sessions, capped by event count and
//   bytes, oldest evicted first, so a long, busy session stays bounded too.
//   Each session reads and writes it only through its own view
//   (forSession()), which is bound to the session's transport when the
//   session connects (bindSessionEventStore). Resumption (Last-Event-ID)
//   replays only events the same session stored on the same stream: the SDK
//   gives every session's standalone GET stream the same id, "_GET_stream",
//   so a stream id alone does not say whose event it is. Event ids carry
//   their stream, a random per-session key and a per-session sequence, so an
//   evicted id still resolves and no id says anything about another
//   session (its key, or how much it was sent).
// - SessionReaper: closes sessions that sent no request for `idleMs` (off
//   unless MCP_SESSION_IDLE_TIMEOUT_SECONDS is set), and sessions that never
//   got an id (an initialize the transport rejected, e.g. HTTP 406) after
//   `pendingGraceMs`, also when the idle timeout is off. Closing runs the
//   transport's onclose, which removes an initialized session from
//   mcp-proxy's table and from FastMCP's list; a request on a reaped session
//   gets 404 "Session not found". The spec tells clients to answer that by
//   re-initializing, but not every client does (see parseSessionIdleTimeout).
//
// Known limits (also in the README, "MCP sessions"):
// - Idle means "no authenticated POST to the MCP endpoint": request-gate.ts
//   checks the token on the other routes without recording activity, and a
//   tool call that runs longer than idleMs is cut when its session is reaped.
// - Only streamable-HTTP sessions are closed for being idle. Legacy /sse
//   sessions are exempt (their POST /messages isn't recorded, so they would
//   look idle while busy); they end when their GET response closes.
// - A resumed standalone GET stream replays what the session missed but does
//   not receive later server-initiated messages; see BoundedEventStore.replay.

import { randomBytes } from "node:crypto";

type JsonRpcMessage = Record<string, unknown>;

const SEQ_WIDTH = 10;
const KEY_BYTES = 16;
const EVENT_ID = /^(.*)_([0-9a-f]{32})_([0-9a-z]{10})$/;
/** The SDK's id for every session's standalone (GET) SSE stream. */
const STANDALONE_STREAM = "_GET_stream";

/**
 * Structural copy of the SDK's EventStore (mcp-proxy bundles its own SDK).
 * Deliberately without getStreamIdForEventId: when a store has it, the SDK
 * answers a Last-Event-ID reconnect with 409 while any earlier stream of that
 * id is still mapped, and the SDK never unmaps a resumed stream when its
 * client goes away, so every later reconnect of that session would get 409.
 */
export interface EventStoreLike {
    storeEvent(streamId: string, message: JsonRpcMessage): Promise<string>;
    replayEventsAfter(lastEventId: string, opts: { send: (eventId: string, message: JsonRpcMessage) => Promise<void> }): Promise<string>;
}

interface StoredEvent {
    owner: string;
    streamId: string;
    seq: number;
    message: JsonRpcMessage;
    bytes: number;
}

export interface BoundedEventStoreOptions {
    maxEvents: number;
    maxBytes: number;
}

export class BoundedEventStore {
    // Map iteration order is insertion order: the first key is the oldest event.
    private readonly events = new Map<string, StoredEvent>();
    private totalBytes = 0;
    private readonly maxEvents: number;
    private readonly maxBytes: number;

    constructor(options: BoundedEventStoreOptions) {
        this.maxEvents = options.maxEvents;
        this.maxBytes = options.maxBytes;
    }

    get size(): number {
        return this.events.size;
    }

    get bytes(): number {
        return this.totalBytes;
    }

    /**
     * A store for one session. It holds no events itself (they live in this
     * pool, under the global caps), so a dropped view frees nothing and leaks
     * nothing; its events age out with everyone else's.
     */
    forSession(): EventStoreLike {
        // A random key (128 bits) and a sequence of the session's own, so an
        // event id cannot be used to guess another session's ids or to count
        // its traffic. Isolation does not rest on the key being secret: a
        // view only ever replays events stored under its own key.
        const owner = randomBytes(KEY_BYTES).toString("hex");
        let issued = 0;
        return {
            storeEvent: async (streamId, message) => this.store(owner, ++issued, streamId, message),
            replayEventsAfter: async (lastEventId, { send }) => this.replay(owner, issued, lastEventId, send),
        };
    }

    private store(owner: string, seq: number, streamId: string, message: JsonRpcMessage): string {
        const eventId = `${streamId}_${owner}_${seq.toString(36).padStart(SEQ_WIDTH, "0")}`;
        // UTF-8 bytes of the serialized message: what it costs as text on the wire.
        const bytes = Buffer.byteLength(JSON.stringify(message), "utf8");
        // A single event larger than the byte cap is never kept: storing it
        // would evict everything else and still exceed the cap.
        if (bytes > this.maxBytes || this.maxEvents === 0) return eventId;
        this.events.set(eventId, { owner, streamId, seq, message, bytes });
        this.totalBytes += bytes;
        while (this.events.size > this.maxEvents || this.totalBytes > this.maxBytes) {
            const oldest = this.events.keys().next().value as string;
            this.totalBytes -= this.events.get(oldest)!.bytes;
            this.events.delete(oldest);
        }
        return eventId;
    }

    /**
     * Stream and sequence of an id this session's view issued, stored or
     * evicted; undefined for anything else, including another session's id.
     */
    private parse(owner: string, issued: number, eventId: string): { streamId: string; seq: number } | undefined {
        const stored = this.events.get(eventId);
        if (stored) return stored.owner === owner ? stored : undefined;
        const m = EVENT_ID.exec(eventId);
        if (!m || m[2] !== owner) return undefined;
        const seq = parseInt(m[3], 36);
        // Not issued by this view (e.g. from before a restart): unknown.
        if (seq < 1 || seq > issued) return undefined;
        return { streamId: m[1], seq };
    }

    private async replay(owner: string, issued: number, lastEventId: string, send: (eventId: string, message: JsonRpcMessage) => Promise<void>): Promise<string> {
        const last = this.parse(owner, issued, lastEventId);
        // Another session's id is treated like an unknown one: nothing replayed.
        if (!last) return "";
        // A session's sequence follows the order it stored its events in, and
        // eviction is oldest-first, so the stored events of this session and
        // stream with a higher sequence are exactly the ones after
        // lastEventId that are still available.
        const pending: Array<[string, JsonRpcMessage]> = [];
        // Whether this session really has the stream: some event of it is
        // still stored. The id's stream part is client text; see the return.
        let streamStored = false;
        for (const [id, event] of this.events) {
            if (event.owner !== owner || event.streamId !== last.streamId) continue;
            streamStored = true;
            if (event.seq > last.seq) pending.push([id, event.message]);
        }
        for (const [id, message] of pending) await send(id, message);
        // The SDK maps the replay response under the id returned here and
        // never unmaps it when the client goes away. Under the standalone id
        // that stale entry makes every later plain GET of the session 409
        // ("Only one SSE stream is allowed"). Returning "" maps the replay
        // under a key nothing looks up, which is what mcp-proxy's own store
        // did by accident ("_GET_stream_..." split on "_" gives ""): the
        // resumed GET gets the missed messages, later GETs get 200, and later
        // server-initiated messages are not written to the resumed stream
        // (they are still stored, and the client's next reconnect replays
        // them). POST streams keep their id, so a response still pending
        // when the client resumes is written to the resumed stream.
        // The same never-unmapped entry is why a POST stream id is returned
        // only while this session still has an event of that stream stored:
        // the id's stream part is whatever the client sent, and returning it
        // as parsed would let "junk<n>_<own key>_<issued seq>" add one
        // mapping (about 2 KB) per GET for the session's lifetime. This way
        // a session can add a mapping only for a stream the server really
        // opened for it (one per real POST stream it resumes; repeating an id
        // reuses its entry), not one per GET. Cost: once every event of a
        // stream is evicted, a response still pending on it is not written
        // to the resumed stream.
        if (last.streamId === STANDALONE_STREAM || !streamStored) return "";
        return last.streamId;
    }
}

/**
 * The store handed to mcp-proxy for every transport. A session's transport
 * gets its own view at connect (bindSessionEventStore); if binding ever fails
 * (an SDK change), this one stores nothing and replays nothing, so the
 * failure costs resumption, never memory or another session's messages.
 */
export class UnboundEventStore implements EventStoreLike {
    constructor(private readonly onUse?: () => void) {}

    async storeEvent(): Promise<string> {
        this.onUse?.();
        // No id: the SDK then writes no "id:" line, so clients do not try to resume.
        return "";
    }

    async replayEventsAfter(): Promise<string> {
        this.onUse?.();
        return "";
    }
}

/**
 * Point a session's transport at its own event store view. The transport
 * mcp-proxy creates (SDK StreamableHTTPServerTransport, wrapping a
 * WebStandardStreamableHTTPServerTransport) reads `_eventStore` on every use,
 * and FastMCP's connect event fires after the transport is attached and
 * before its first request is handled, so nothing is stored before this.
 * Returns false, changing nothing, if the transport is not the expected
 * shape or does not hold `unbound`.
 */
export function bindSessionEventStore(transport: unknown, unbound: EventStoreLike, view: EventStoreLike): boolean {
    if (!isStreamableHttpTransport(transport)) return false;
    const inner = (transport as { _webStandardTransport: { _eventStore?: unknown } })._webStandardTransport;
    if (inner._eventStore !== unbound) return false;
    inner._eventStore = view;
    return true;
}

/**
 * Whether a session's transport is the SDK's streamable-HTTP one (the /mcp
 * endpoint), the only kind the idle reaper closes. The legacy /sse transport
 * (SSEServerTransport) is not: mcp-proxy routes its POST /messages around
 * authenticate, so the reaper never hears of its activity, and the session
 * ends by itself when its GET response closes. Same shape probe as
 * bindSessionEventStore, so an SDK change breaks both together; the
 * unbound-store warning is the tell.
 */
export function isStreamableHttpTransport(transport: unknown): boolean {
    const inner = (transport as { _webStandardTransport?: unknown } | undefined)?._webStandardTransport;
    return typeof inner === "object" && inner !== null;
}

/**
 * MCP_SESSION_IDLE_TIMEOUT_SECONDS: unset or empty is 0, which closes no
 * session for being idle. Opt-in because a client that does not
 * re-initialize after a 404 fails every call on a reaped session until it
 * rebuilds its transport; the bounded event store caps memory either way.
 * Throws on anything but a non-negative integer.
 */
export function parseSessionIdleTimeout(raw: string | undefined): number {
    if (raw === undefined || raw.trim() === "") return 0;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) throw new Error(`MCP_SESSION_IDLE_TIMEOUT_SECONDS must be a non-negative integer, got '${raw}'.`);
    return n;
}

export interface ReapableSession {
    /** Identity across sweeps (the FastMCPSession); sessions without an id are tracked by it. */
    readonly ref: object;
    readonly sessionId?: string;
    /**
     * Never closed for being idle (a session with an id); the id-less
     * cleanup still applies. Set for legacy /sse sessions: their POSTs
     * never authenticate, so they would never count as activity, and their
     * lifetime is the open GET response anyway.
     */
    readonly idleExempt?: boolean;
    close(): Promise<void>;
}

export interface ReapCounts {
    idle: number;
    uninitialized: number;
}

export interface SessionReaperOptions {
    /** Close an initialized session after this long without a request; Infinity never does. */
    idleMs: number;
    /** Close a session that still has no id after this long (its initialize failed). */
    pendingGraceMs: number;
    sessions: () => readonly ReapableSession[];
    now?: () => number;
    onReap?: (counts: ReapCounts) => void;
}

export class SessionReaper {
    private readonly lastSeen = new Map<string, number>();
    // Strong refs, but only to sessions the last sweep listed: pruned every sweep.
    private readonly pending = new Map<object, number>();
    private readonly idleMs: number;
    private readonly pendingGraceMs: number;
    private readonly sessions: () => readonly ReapableSession[];
    private readonly now: () => number;
    private readonly onReap?: (counts: ReapCounts) => void;

    constructor(options: SessionReaperOptions) {
        this.idleMs = options.idleMs;
        this.pendingGraceMs = options.pendingGraceMs;
        this.sessions = options.sessions;
        this.now = options.now ?? Date.now;
        this.onReap = options.onReap;
    }

    /**
     * Record activity for a session id taken from a request's mcp-session-id
     * header. Call it only for requests that passed authentication, or anyone
     * who knows a session id can keep that session open.
     */
    touch(sessionId: string | string[] | undefined): void {
        const id = Array.isArray(sessionId) ? sessionId[0] : sessionId;
        // Only ids already tracked: an unknown id is either a session sweep()
        // has not seen yet (it stamps them) or a bogus header, which must not
        // grow this map.
        if (id && this.lastSeen.has(id)) this.lastSeen.set(id, this.now());
    }

    /** Close every session idle for longer than idleMs, or still without an id after pendingGraceMs. */
    async sweep(): Promise<ReapCounts> {
        const now = this.now();
        const live = new Set<string>();
        const livePending = new Set<object>();
        const idle: ReapableSession[] = [];
        const uninitialized: ReapableSession[] = [];
        for (const session of this.sessions()) {
            const id = session.sessionId;
            if (!id) {
                // No id: an initialize in flight (milliseconds), or one the
                // transport rejected, which nothing else will ever close.
                livePending.add(session.ref);
                const since = this.pending.get(session.ref);
                if (since === undefined) this.pending.set(session.ref, now);
                else if (now - since > this.pendingGraceMs) uninitialized.push(session);
                continue;
            }
            // Not tracked at all: nothing to stamp, nothing to forget.
            if (session.idleExempt) continue;
            live.add(id);
            const seen = this.lastSeen.get(id);
            // First sighting: the session was just created (its initialize
            // request carried no id to touch), so its idle clock starts now.
            if (seen === undefined) this.lastSeen.set(id, now);
            else if (now - seen > this.idleMs) idle.push(session);
        }
        for (const id of this.lastSeen.keys()) if (!live.has(id)) this.lastSeen.delete(id);
        for (const ref of this.pending.keys()) if (!livePending.has(ref)) this.pending.delete(ref);
        for (const session of idle) this.lastSeen.delete(session.sessionId!);
        for (const session of uninitialized) this.pending.delete(session.ref);
        for (const session of [...idle, ...uninitialized]) {
            try {
                await session.close();
            } catch {
                // A failed close leaves the session listed; the next sweep sees
                // it as new and retries after another idle (or grace) period.
            }
        }
        const counts = { idle: idle.length, uninitialized: uninitialized.length };
        if (counts.idle + counts.uninitialized > 0) this.onReap?.(counts);
        return counts;
    }

    get tracked(): number {
        return this.lastSeen.size + this.pending.size;
    }
}
