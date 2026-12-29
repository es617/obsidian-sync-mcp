/**
 * Browser UI for the vault, served under /web on the same server as MCP.
 *
 * - Login with MCP_AUTH_TOKEN; the session is a stateless HMAC-signed cookie
 *   (key derived from the password, so changing the password logs everyone out).
 * - JSON API under /web/api/* backed by the same VaultBackend and SearchIndex
 *   the MCP tools use, honoring READ_ONLY and WRITE_FOLDERS.
 * - Static frontend from ../web (works from src/ under tsx and from dist/).
 */

import { createHmac, createHash } from "crypto";
import { readFile } from "fs/promises";
import { createRequire } from "module";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import type { Hono, Context } from "hono";
import { safeEqual } from "./auth.js";
import type { CfAccessVerifier } from "./cf-access.js";
import { makeDeepLink } from "./deeplink.js";
import { validateNotePath } from "./note-path.js";
import type { SearchIndex } from "./search.js";
import type { SyncBeforeSearch } from "./tools.js";
import { NoteExistsError, type VaultBackend } from "./vault-backend.js";
import { refuseWrite } from "./vault-readscope.js";
import type { WriteAction, WriteScope } from "./write-scope.js";

export const SESSION_COOKIE = "obsidian_web_session";
const SESSION_TTL_MS = (parseInt(process.env.WEB_SESSION_DAYS ?? "30") || 30) * 24 * 3600 * 1000;
const MAX_NOTE_BYTES = 5 * 1024 * 1024;

export interface WebOptions {
    vault: VaultBackend;
    searchIndex: SearchIndex;
    vaultName: string;
    /** Password login (MCP_AUTH_TOKEN / WEB_PASSWORD). Ignored when cfAccess is set. */
    password?: string;
    /** Cloudflare Access: trust only requests carrying a valid Access JWT. */
    cfAccess?: CfAccessVerifier;
    baseUrl: string;
    /**
     * Dedicated hostname for the web UI (WEB_HOSTNAME, e.g. "notes.example.com").
     * Requests for that host only reach /web; "/" redirects there and the MCP
     * and OAuth endpoints answer 404, so the UI host cannot be used to reach MCP.
     */
    webHostname?: string;
    readOnly: boolean;
    writeFolders: WriteScope;
    syncBeforeSearch?: SyncBeforeSearch;
    /** Override for tests. */
    now?: () => number;
}

// --- Session cookie ---

function sessionKey(password: string): Buffer {
    return createHash("sha256").update(`obsidian-web-session:${password}`).digest();
}

export function signSession(password: string, expiresAt: number): string {
    const sig = createHmac("sha256", sessionKey(password)).update(String(expiresAt)).digest("base64url");
    return `${expiresAt}.${sig}`;
}

export function verifySession(password: string, value: string | undefined, now: number): boolean {
    if (!value) return false;
    const dot = value.indexOf(".");
    if (dot <= 0) return false;
    const expiresAt = Number(value.slice(0, dot));
    if (!Number.isFinite(expiresAt) || expiresAt <= now) return false;
    return safeEqual(value, signSession(password, expiresAt));
}

function readCookie(header: string | undefined, name: string): string | undefined {
    if (!header) return undefined;
    for (const part of header.split(";")) {
        const eq = part.indexOf("=");
        if (eq === -1) continue;
        if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
    }
    return undefined;
}

// --- Static assets ---

const here = dirname(fileURLToPath(import.meta.url));
const webDir = join(here, "..", "web");
const require = createRequire(import.meta.url);

function resolveVendor(pkg: string, file: string): string {
    const entry = require.resolve(pkg);
    // Walk up from the resolved entry to the package root.
    let dir = dirname(entry);
    while (!dir.endsWith(join("node_modules", pkg)) && dir !== dirname(dir)) dir = dirname(dir);
    return join(dir, file);
}

const ASSETS: Record<string, { file: () => string; type: string }> = {
    "app.js": { file: () => join(webDir, "app.js"), type: "text/javascript; charset=utf-8" },
    "style.css": { file: () => join(webDir, "style.css"), type: "text/css; charset=utf-8" },
    "marked.js": { file: () => resolveVendor("marked", "lib/marked.umd.js"), type: "text/javascript; charset=utf-8" },
    "purify.js": { file: () => resolveVendor("dompurify", "dist/purify.min.js"), type: "text/javascript; charset=utf-8" },
    "icon.svg": { file: () => join(webDir, "icon.svg"), type: "image/svg+xml" },
    "manifest.webmanifest": { file: () => join(webDir, "manifest.webmanifest"), type: "application/manifest+json" },
};
const assetCache = new Map<string, string>();

async function loadText(path: string): Promise<string> {
    const cached = assetCache.get(path);
    if (cached !== undefined) return cached;
    const text = await readFile(path, "utf-8");
    if (process.env.LOG_LEVEL !== "debug") assetCache.set(path, text);
    return text;
}

const CSP = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
].join("; ");

function securityHeaders(c: Context) {
    c.header("Content-Security-Policy", CSP);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Frame-Options", "DENY");
}

function escapeHtml(s: string): string {
    return s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

function loginPage(vaultName: string, error?: string): string {
    return `<!DOCTYPE html>
<html lang="sv"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Logga in – ${escapeHtml(vaultName)}</title>
<link rel="icon" href="/web/assets/icon.svg"><link rel="stylesheet" href="/web/assets/style.css"></head>
<body class="login-body"><form class="login-card" method="post" action="/web/login">
<img src="/web/assets/icon.svg" alt="" width="48" height="48">
<h1>${escapeHtml(vaultName)}</h1>
${error ? `<p class="login-error">${escapeHtml(error)}</p>` : ""}
<input type="password" name="password" placeholder="Lösenord" autocomplete="current-password" autofocus required>
<button type="submit">Logga in</button>
</form></body></html>`;
}

// --- Mounting ---

export function mountWebUI(app: Hono, opts: WebOptions): void {
    const { vault, searchIndex, vaultName, readOnly, writeFolders, cfAccess } = opts;
    const password = opts.password ?? "";
    if (!cfAccess && !password) throw new Error("mountWebUI needs a password or a Cloudflare Access verifier");
    const now = opts.now ?? Date.now;
    const secure = opts.baseUrl.startsWith("https://");
    const expectedOrigin = (() => {
        try {
            return new URL(opts.baseUrl).origin;
        } catch {
            return undefined;
        }
    })();

    // Login rate limiting: exponential backoff after repeated failures.
    let failed = 0;
    let lockouts = 0;
    let lockedUntil = 0;

    const isAuthed = async (c: Context): Promise<boolean> => {
        if (cfAccess) {
            const token = c.req.header("cf-access-jwt-assertion") ?? readCookie(c.req.header("cookie"), "CF_Authorization");
            return (await cfAccess.verify(token)) !== null;
        }
        return verifySession(password, readCookie(c.req.header("cookie"), SESSION_COOKIE), now());
    };

    const canAction = (path: string, action: WriteAction) => !readOnly && refuseWrite(vault, path, action, writeFolders) === null;
    const canWrite = (path: string) => canAction(path, "update");

    /** Same-origin check for state-changing requests (defense in depth next to SameSite=Strict). */
    const sameOrigin = (c: Context) => {
        if (c.req.header("x-obsidian-web") !== "1") return false;
        const origin = c.req.header("origin");
        if (!origin) return true; // same-origin fetches may omit Origin on some browsers
        if (expectedOrigin && origin === expectedOrigin) return true;
        const host = c.req.header("host");
        try {
            return !!host && new URL(origin).host === host;
        } catch {
            return false;
        }
    };

    if (opts.webHostname) {
        const webHost = opts.webHostname.toLowerCase();
        app.use("*", async (c, next) => {
            const host = (c.req.header("host") ?? "").toLowerCase().replace(/:\d+$/, "");
            if (host !== webHost) return next();
            const path = c.req.path;
            if (path === "/web" || path.startsWith("/web/")) return next();
            if (path === "/" || path === "/index.html") return c.redirect("/web/", 302);
            return c.text("Not found", 404);
        });
    }

    app.get("/web", (c) => c.redirect("/web/"));

    app.get("/web/", async (c) => {
        securityHeaders(c);
        c.header("Cache-Control", "no-store");
        if (!(await isAuthed(c))) {
            if (cfAccess) return c.text("Forbidden: Cloudflare Access identity required.", 403);
            return c.html(loginPage(vaultName));
        }
        return c.html(await loadText(join(webDir, "index.html")));
    });

    app.post("/web/login", async (c) => {
        if (cfAccess) return c.redirect("/web/", 303);
        securityHeaders(c);
        c.header("Cache-Control", "no-store");
        if (now() < lockedUntil) {
            const secs = Math.ceil((lockedUntil - now()) / 1000);
            return c.html(loginPage(vaultName, `För många försök. Vänta ${secs} s.`), 429);
        }
        let submitted = "";
        try {
            const body = await c.req.parseBody();
            submitted = typeof body.password === "string" ? body.password : "";
        } catch {
            /* fall through as wrong password */
        }
        if (!safeEqual(submitted, password)) {
            failed++;
            if (failed >= 5) {
                lockouts++;
                lockedUntil = now() + 5000 * 2 ** Math.min(lockouts - 1, 10);
                failed = 0;
            }
            return c.html(loginPage(vaultName, "Fel lösenord."), 401);
        }
        failed = 0;
        lockouts = 0;
        const expiresAt = now() + SESSION_TTL_MS;
        const cookie = [
            `${SESSION_COOKIE}=${signSession(password, expiresAt)}`,
            "Path=/web",
            "HttpOnly",
            "SameSite=Strict",
            `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
            secure ? "Secure" : "",
        ].filter(Boolean).join("; ");
        c.header("Set-Cookie", cookie);
        return c.redirect("/web/", 303);
    });

    app.post("/web/logout", (c) => {
        if (cfAccess) return c.redirect("/cdn-cgi/access/logout", 303);
        c.header("Set-Cookie", `${SESSION_COOKIE}=; Path=/web; HttpOnly; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`);
        return c.redirect("/web/", 303);
    });

    app.get("/web/assets/:name", async (c) => {
        const asset = ASSETS[c.req.param("name")];
        if (!asset) return c.notFound();
        securityHeaders(c);
        c.header("Content-Type", asset.type);
        c.header("Cache-Control", "no-cache");
        try {
            return c.body(await loadText(asset.file()));
        } catch {
            return c.notFound();
        }
    });

    // --- API (all routes require a session) ---

    app.use("/web/api/*", async (c, next) => {
        c.header("Cache-Control", "no-store");
        c.header("X-Content-Type-Options", "nosniff");
        if (!(await isAuthed(c))) return c.json({ error: "unauthorized" }, 401);
        if (c.req.method !== "GET" && c.req.method !== "HEAD" && !sameOrigin(c)) {
            return c.json({ error: "cross-origin request rejected" }, 403);
        }
        await next();
    });

    const badPath = (path: string | undefined): string | null => {
        if (!path) return "path is required";
        try {
            validateNotePath(path);
            return null;
        } catch (err) {
            return (err as Error).message;
        }
    };

    app.get("/web/api/info", (c) =>
        c.json({
            vaultName,
            readOnly,
            writeFolders: writeFolders ? writeFolders.map((r) => ({ folder: r.folder, allow: [...r.allow] })) : null,
            index: { state: searchIndex.state, notes: searchIndex.size },
        }),
    );

    app.get("/web/api/notes", async (c) => {
        let notes = searchIndex.listWithMtime();
        if (notes.length === 0 && searchIndex.state !== "ready") {
            notes = await vault.listNotesWithMtime();
        }
        return c.json({
            notes: notes.map((n) => ({ ...n, writable: canWrite(n.path) })),
            index: { state: searchIndex.state, notes: searchIndex.size },
        });
    });

    app.get("/web/api/note", async (c) => {
        const path = c.req.query("path");
        const err = badPath(path);
        if (err) return c.json({ error: err }, 400);
        const content = await vault.readNote(path!);
        if (content === null) return c.json({ error: "not found" }, 404);
        const meta = await vault.getMetadata(path!);
        return c.json({
            path,
            content,
            mtime: meta?.mtime ?? searchIndex.getMtime(path!),
            ctime: meta?.ctime ?? null,
            tags: meta?.tags ?? searchIndex.getTags(path!),
            backlinks: searchIndex.getBacklinks(path!),
            writable: canWrite(path!),
            deepLink: makeDeepLink(vaultName, path!),
        });
    });

    app.put("/web/api/note", async (c) => {
        let body: { path?: string; content?: string; expectedMtime?: number | null; create?: boolean };
        try {
            body = await c.req.json();
        } catch {
            return c.json({ error: "invalid JSON" }, 400);
        }
        const { path, content } = body;
        const err = badPath(path);
        if (err) return c.json({ error: err }, 400);
        if (typeof content !== "string") return c.json({ error: "content must be a string" }, 400);
        if (Buffer.byteLength(content) > MAX_NOTE_BYTES) return c.json({ error: "note too large" }, 413);
        if (body.create) {
            if (!canAction(path!, "create")) return c.json({ error: "write access denied for this path" }, 403);
            try {
                const ok = await vault.writeNote(path!, content, { mode: "create" });
                if (!ok) return c.json({ error: "write failed" }, 500);
            } catch (writeErr) {
                if (writeErr instanceof NoteExistsError) return c.json({ error: "a note with that name already exists" }, 409);
                throw writeErr;
            }
            const meta = await vault.getMetadata(path!);
            const mtime = meta?.mtime ?? now();
            searchIndex.update(path!, content, mtime);
            return c.json({ ok: true, path, mtime });
        }
        if (!canAction(path!, "update") && !canAction(path!, "create")) {
            return c.json({ error: "write access denied for this path" }, 403);
        }
        const current = await vault.getMetadata(path!);
        if (!canAction(path!, current ? "update" : "create")) {
            return c.json({ error: "write access denied for this path" }, 403);
        }
        if (typeof body.expectedMtime === "number" && current && current.mtime !== body.expectedMtime) {
            const latest = await vault.readNote(path!);
            return c.json({ error: "conflict", mtime: current.mtime, content: latest }, 409);
        }
        const ok = await vault.writeNote(path!, content);
        if (!ok) return c.json({ error: "write failed" }, 500);
        const meta = await vault.getMetadata(path!);
        const mtime = meta?.mtime ?? now();
        searchIndex.update(path!, content, mtime);
        return c.json({ ok: true, path, mtime });
    });

    app.delete("/web/api/note", async (c) => {
        const path = c.req.query("path");
        const err = badPath(path);
        if (err) return c.json({ error: err }, 400);
        if (!canAction(path!, "delete")) return c.json({ error: "write access denied for this path" }, 403);
        const ok = await vault.deleteNote(path!);
        if (!ok) return c.json({ error: "not found" }, 404);
        searchIndex.remove(path!);
        return c.json({ ok: true });
    });

    app.post("/web/api/move", async (c) => {
        let body: { from?: string; to?: string };
        try {
            body = await c.req.json();
        } catch {
            return c.json({ error: "invalid JSON" }, 400);
        }
        const err = badPath(body.from) ?? badPath(body.to);
        if (err) return c.json({ error: err }, 400);
        if (!canAction(body.from!, "delete") || !canAction(body.to!, "create")) return c.json({ error: "write access denied for this path" }, 403);
        if (await vault.getMetadata(body.to!)) return c.json({ error: "a note with that name already exists" }, 409);
        let ok: boolean;
        try {
            ok = await vault.moveNote(body.from!, body.to!);
        } catch (moveErr) {
            if (moveErr instanceof NoteExistsError) return c.json({ error: "a note with that name already exists" }, 409);
            throw moveErr;
        }
        if (!ok) return c.json({ error: "move failed" }, 500);
        searchIndex.remove(body.from!);
        const content = await vault.readNote(body.to!);
        if (content !== null) searchIndex.update(body.to!, content, (await vault.getMetadata(body.to!))?.mtime ?? now());
        return c.json({ ok: true, path: body.to });
    });

    app.get("/web/api/search", async (c) => {
        const q = (c.req.query("q") ?? "").trim().slice(0, 200);
        const tag = c.req.query("tag")?.replace(/^#/, "") || undefined;
        if (!q && !tag) return c.json({ hits: [], total: 0 });
        if (opts.syncBeforeSearch) await opts.syncBeforeSearch();
        const terms = q ? [q] : undefined;
        if (!terms) {
            // Tag-only: list every note with the tag, newest first.
            const hits = searchIndex
                .listWithMtime()
                .filter((n) => searchIndex.getTags(n.path).includes(tag!))
                .sort((a, b) => b.mtime - a.mtime)
                .map((n) => ({ ...n, snippet: "", nameHit: false, matched: 0 }));
            return c.json({ hits: hits.slice(0, 200), total: hits.length });
        }
        const { hits, total } = searchIndex.search({ terms, tag, limit: 100 });
        return c.json({ hits, total });
    });

    app.get("/web/api/tags", (c) => c.json({ tags: searchIndex.listAllTags() }));

    console.log(`Web UI auth: ${cfAccess ? `Cloudflare Access (${cfAccess.issuer})` : "password"}.`);
    console.log(`Web UI enabled at ${opts.baseUrl.replace(/\/$/, "")}/web/`);
}
