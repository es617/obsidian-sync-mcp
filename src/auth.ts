/**
 * Password-gated OAuth provider for MCP.
 *
 * Implements a self-contained OAuth 2.1 flow:
 * - Claude connects -> gets 401 with metadata pointer
 * - Claude discovers /.well-known/oauth-protected-resource
 * - Claude registers via /oauth/register (DCR)
 * - Claude redirects user to /oauth/authorize
 * - User sees a password page, enters MCP_AUTH_TOKEN
 * - Claude exchanges code for access token via /oauth/token
 * - All subsequent requests carry Bearer token
 *
 * No external identity provider needed.
 */

import { randomUUID, randomBytes, createHash, scryptSync, timingSafeEqual } from "crypto";
import { readFile, writeFile, mkdir, chmod } from "fs/promises";
import { dirname } from "path";
import type { Hono } from "hono";
import { BodyTooLargeError, readBodyLimited } from "./uploads.js";

interface PendingAuth {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    state: string;
    code: string;
    createdAt: number;
    approved: boolean;
}

interface TokenRecord {
    accessToken: string;
    refreshToken: string;
    clientId: string;
    expiresAt: number;
    refreshExpiresAt: number;
}

interface RegisteredClient {
    clientId: string;
    clientSecret?: string;
    tokenEndpointAuthMethod: "client_secret_post" | "none";
    redirectUris: string[];
    clientName?: string;
    createdAt?: number;
}

const TOKEN_EXPIRY_MS = 3600 * 1000; // 1 hour
const DEFAULT_REFRESH_DAYS = 14;
const REFRESH_EXPIRY_MS = (parseInt(process.env.MCP_REFRESH_DAYS ?? String(DEFAULT_REFRESH_DAYS)) || DEFAULT_REFRESH_DAYS) * 24 * 3600 * 1000;
const MAX_FAILED_BEFORE_LOCKOUT = 5;
const BASE_LOCKOUT_MS = 5 * 1000; // 5 seconds, doubles each lockout
const MAX_CLIENTS = 100;
const MAX_PENDING = 100;
const PENDING_TTL_MS = 10 * 60 * 1000; // 10 minutes
/** The OAuth endpoints are open to anyone and read their body into memory; the largest real one is a registration of a few KB. */
const MAX_OAUTH_BODY_BYTES = 64 * 1024;

/**
 * Constant-time string comparison for secrets. Comparing SHA-256 digests gives
 * timingSafeEqual equal-length inputs, so it never throws on a length or
 * encoding mismatch and the secret's length is not revealed.
 */
export function safeEqual(a: string, b: string): boolean {
    const da = createHash("sha256").update(a).digest();
    const db = createHash("sha256").update(b).digest();
    return timingSafeEqual(da, db);
}

/** `<salt>:<scrypt hash>` of the password, to tell after a restart whether it changed. */
function passwordCheck(password: string, salt = randomBytes(16).toString("hex")): string {
    return `${salt}:${scryptSync(password, salt, 32).toString("hex")}`;
}

export interface AuthHandle {
    validateToken: (auth: string | undefined) => boolean;
    /** Whether the header carries an access token this server issued, even an expired one. */
    issuedToken: (auth: string | undefined) => boolean;
    saveTokens: () => Promise<void>;
    loadTokens: () => Promise<boolean>;
    cleanup: () => void;
}

export function mountPasswordAuth(app: Hono, baseUrl: string, password: string, persistPath?: string, mcpEndpoint = "/mcp"): AuthHandle {
    const pendingAuths = new Map<string, PendingAuth>();
    const csrfTokens = new Map<string, string>(); // code -> csrf token
    const tokens = new Map<string, TokenRecord>();
    const refreshTokens = new Map<string, TokenRecord>();
    const clients = new Map<string, RegisteredClient>();
    const savedPasswordCheck = persistPath ? passwordCheck(password) : "";

    // Cleanup expired pending auths and CSRF tokens
    function cleanupPending() {
        const now = Date.now();
        for (const [code, pending] of pendingAuths) {
            if (now - pending.createdAt > PENDING_TTL_MS) {
                pendingAuths.delete(code);
                csrfTokens.delete(code);
            }
        }
    }

    // Rate limiting: exponential backoff, never resets until success
    let failedAttempts = 0;
    let lockoutCount = 0;
    let lockedUntil = 0;

    // Persist clients + tokens. Called on every state change (not just the
    // periodic save): a restart or Fly suspend right after registration or
    // token issuance must not lose the new state.
    async function persist(): Promise<void> {
        if (!persistPath) return;
        try {
            await mkdir(dirname(persistPath), { recursive: true });
            const now = Date.now();
            const activeTokens = [...tokens.entries()].filter(([, r]) => r.expiresAt > now);
            const activeRefresh = [...refreshTokens.entries()].filter(([, r]) => r.refreshExpiresAt > now);
            const data = JSON.stringify({
                passwordCheck: savedPasswordCheck,
                tokens: Object.fromEntries(activeTokens),
                refreshTokens: Object.fromEntries(activeRefresh),
                clients: Object.fromEntries(clients),
            });
            await writeFile(persistPath, data, { encoding: "utf-8", mode: 0o600 });
            await chmod(persistPath, 0o600);
        } catch (err) {
            console.error("Failed to save auth tokens:", err);
        }
    }

    // HTTPS warning
    if (!baseUrl.startsWith("https://") && !baseUrl.includes("localhost")) {
        console.warn("WARNING: BASE_URL is not HTTPS. OAuth tokens will be sent in cleartext. Use a tunnel (cloudflared, tailscale, ngrok) to provide TLS.");
    }

    // --- Discovery endpoints ---

    // RFC 9728 §3.1: the metadata for a resource with a path lives at the
    // well-known URI with that path appended, and its `resource` must be the
    // resource's own URL. The MCP endpoint is BASE_URL/mcp, and the 401's
    // WWW-Authenticate points here. The root document is kept as it was,
    // naming the origin, for clients that only probe /.well-known; MCP's SDK
    // accepts either because the origin is a prefix of the endpoint (#75).
    app.get("/.well-known/oauth-protected-resource", (c) => {
        return c.json({
            resource: baseUrl,
            authorization_servers: [baseUrl],
            scopes_supported: ["mcp"],
        });
    });

    app.get(`/.well-known/oauth-protected-resource${mcpEndpoint}`, (c) => {
        return c.json({
            resource: `${baseUrl}${mcpEndpoint}`,
            authorization_servers: [baseUrl],
            scopes_supported: ["mcp"],
        });
    });

    app.get("/.well-known/oauth-authorization-server", (c) => {
        return c.json({
            issuer: baseUrl,
            authorization_endpoint: `${baseUrl}/oauth/authorize`,
            token_endpoint: `${baseUrl}/oauth/token`,
            registration_endpoint: `${baseUrl}/oauth/register`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["client_secret_post", "none"],
            scopes_supported: ["mcp"],
        });
    });

    app.use("/oauth/*", async (c, next) => {
        if (c.req.method === "POST") {
            // Closing the connection stops the rest of the body from being read.
            const tooLarge = () => c.json({ error: "invalid_request", error_description: "Request body too large" }, 413, { Connection: "close" });
            // Refused from the header alone when it says so, else cut off while reading.
            if (Number(c.req.header("content-length")) > MAX_OAUTH_BODY_BYTES) return tooLarge();
            try {
                const body = await readBodyLimited(c.req.raw.body, MAX_OAUTH_BODY_BYTES);
                c.req.raw = new Request(c.req.raw.url, { method: "POST", headers: c.req.raw.headers, body });
            } catch (err) {
                if (err instanceof BodyTooLargeError) return tooLarge();
                throw err;
            }
        }
        await next();
    });

    // --- Dynamic Client Registration (RFC 7591) ---

    app.post("/oauth/register", async (c) => {
        if (clients.size >= MAX_CLIENTS) {
            // Evict the oldest client with no live tokens to make room; only
            // reject when every slot is held by a client with active tokens.
            const activeClientIds = new Set<string>();
            for (const r of tokens.values()) activeClientIds.add(r.clientId);
            for (const r of refreshTokens.values()) activeClientIds.add(r.clientId);
            let oldest: RegisteredClient | undefined;
            for (const client of clients.values()) {
                if (activeClientIds.has(client.clientId)) continue;
                if (!oldest || (client.createdAt ?? 0) < (oldest.createdAt ?? 0)) oldest = client;
            }
            if (!oldest) {
                return c.json({ error: "too_many_clients" }, 429);
            }
            clients.delete(oldest.clientId);
        }
        const body = await c.req.json();

        // Validate redirect_uris
        const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris.slice(0, 5) : [];
        if (redirectUris.length === 0) {
            return c.json({ error: "invalid_client_metadata", error_description: "redirect_uris required" }, 400);
        }
        const safeUri = (u: any) => {
            if (typeof u !== "string" || u.length > 2048) return false;
            const lower = u.toLowerCase();
            return !lower.startsWith("javascript:") && !lower.startsWith("data:") && !lower.startsWith("file:");
        };
        if (redirectUris.some((u: any) => !safeUri(u))) {
            return c.json({ error: "invalid_client_metadata", error_description: "invalid redirect_uri" }, 400);
        }

        const clientId = randomUUID();
        // Honor the client's requested auth method (RFC 7591 §2). Only
        // "client_secret_post" and "none" are advertised as supported, so
        // anything else falls back to the confidential-client default rather
        // than silently registering a method we don't understand.
        const tokenEndpointAuthMethod: "client_secret_post" | "none" =
            body.token_endpoint_auth_method === "none" ? "none" : "client_secret_post";
        const clientSecret = tokenEndpointAuthMethod === "none" ? undefined : randomBytes(32).toString("hex");
        const clientName = typeof body.client_name === "string" ? body.client_name.slice(0, 256) : undefined;

        const client: RegisteredClient = {
            clientId,
            clientSecret,
            tokenEndpointAuthMethod,
            redirectUris,
            clientName,
            createdAt: Date.now(),
        };
        clients.set(clientId, client);
        await persist();

        console.log(
            `Auth: registered client_id=${clientId} redirect_uris=${JSON.stringify(redirectUris)} ` +
            `requested_auth_method=${JSON.stringify(body.token_endpoint_auth_method ?? "(unspecified)")} (responding with ${tokenEndpointAuthMethod})`
        );

        return c.json({
            client_id: clientId,
            ...(clientSecret ? { client_secret: clientSecret } : {}),
            redirect_uris: client.redirectUris,
            client_name: client.clientName,
            token_endpoint_auth_method: tokenEndpointAuthMethod,
        }, 201);
    });

    // --- Authorization endpoint ---

    app.get("/oauth/authorize", (c) => {
        const clientId = c.req.query("client_id") ?? "";
        const redirectUri = c.req.query("redirect_uri") ?? "";
        const codeChallenge = c.req.query("code_challenge") ?? "";
        const codeChallengeMethod = c.req.query("code_challenge_method") ?? "S256";
        const state = c.req.query("state") ?? "";

        // Validate redirect URI against registered client
        const client = clients.get(clientId);
        if (!client) {
            console.warn(`Auth: /oauth/authorize unknown client_id=${JSON.stringify(clientId)}`);
            return c.text("Unknown client", 400);
        }
        if (!client.redirectUris.includes(redirectUri)) {
            console.warn(
                `Auth: /oauth/authorize redirect_uri mismatch. received=${JSON.stringify(redirectUri)} ` +
                `registered=${JSON.stringify(client.redirectUris)}`
            );
            return c.text("Invalid redirect URI", 400);
        }

        // Require S256 PKCE
        if (codeChallengeMethod !== "S256" || !codeChallenge) {
            console.warn(`Auth: /oauth/authorize missing/unsupported PKCE. method=${JSON.stringify(codeChallengeMethod)} challenge_present=${!!codeChallenge}`);
            return c.text("PKCE with S256 is required", 400);
        }

        cleanupPending();
        if (pendingAuths.size >= MAX_PENDING) {
            // Anyone can open sign-in pages, so refusing new ones would let a
            // stranger keep the owner out. Drop the oldest page still waiting
            // for the password instead (a Map iterates in insertion order).
            const oldest = [...pendingAuths.values()].find((p) => !p.approved);
            if (!oldest) return c.text("Too many pending authorizations", 429);
            pendingAuths.delete(oldest.code);
            csrfTokens.delete(oldest.code);
        }

        const code = randomBytes(32).toString("hex");
        pendingAuths.set(code, {
            clientId,
            redirectUri,
            codeChallenge,
            codeChallengeMethod,
            state,
            code,
            createdAt: Date.now(),
            approved: false,
        });

        console.log(`Auth: /oauth/authorize accepted client_id=${clientId} redirect_uri=${JSON.stringify(redirectUri)}`);

        const csrf = randomBytes(32).toString("hex");
        csrfTokens.set(code, csrf);
        return c.html(renderPasswordPage(code, csrf, hostOf(redirectUri), client.clientName));
    });

    // --- Approval handler ---

    app.post("/oauth/approve", async (c) => {
        const body = await c.req.parseBody();
        const code = body["code"] as string;
        const submittedCsrf = body["csrf"] as string;
        const submittedPassword = body["password"] as string;

        const pending = pendingAuths.get(code);
        const expectedCsrf = csrfTokens.get(code);
        if (!pending || !expectedCsrf) {
            return c.html("<p>Invalid or expired authorization request.</p>", 400);
        }

        // Validate CSRF token
        if (typeof submittedCsrf !== "string" || !safeEqual(submittedCsrf, expectedCsrf)) {
            return c.html("<p>Invalid request.</p>", 403);
        }

        // Rate limiting: check lockout
        if (Date.now() < lockedUntil) {
            const waitSec = Math.ceil((lockedUntil - Date.now()) / 1000);
            console.warn(`Auth: locked out, ${waitSec}s remaining`);
            const newCsrf = randomBytes(32).toString("hex");
            csrfTokens.set(code, newCsrf);
            return c.html(renderPasswordPage(code, newCsrf, hostOf(pending.redirectUri), clients.get(pending.clientId)?.clientName, `Too many attempts. Try again in ${waitSec} seconds.`), 429);
        }

        if (typeof submittedPassword !== "string" || !safeEqual(submittedPassword, password)) {
            failedAttempts++;
            console.warn(`Auth: failed attempt ${failedAttempts} total`);

            // Rotate CSRF token on each failed attempt
            const newCsrf = randomBytes(32).toString("hex");
            csrfTokens.set(code, newCsrf);

            if (failedAttempts >= MAX_FAILED_BEFORE_LOCKOUT) {
                lockoutCount = Math.min(lockoutCount + 1, 10);
                const lockoutMs = BASE_LOCKOUT_MS * Math.pow(2, lockoutCount - 1);
                lockedUntil = Date.now() + lockoutMs;
                console.warn(`Auth: lockout #${lockoutCount}, ${lockoutMs / 1000}s`);
                return c.html(renderPasswordPage(code, newCsrf, hostOf(pending.redirectUri), clients.get(pending.clientId)?.clientName, `Too many attempts. Try again in ${Math.ceil(lockoutMs / 1000)} seconds.`), 429);
            }

            return c.html(renderPasswordPage(code, newCsrf, hostOf(pending.redirectUri), clients.get(pending.clientId)?.clientName, "Wrong password."), 401);
        }

        // Password correct — reset everything
        failedAttempts = 0;
        lockoutCount = 0;
        lockedUntil = 0;
        csrfTokens.delete(code);
        // Mark the code redeemable only now that the password has been verified.
        // Without this, /oauth/token would accept the code straight out of the
        // authorize page before any password was entered.
        pending.approved = true;
        console.log("Auth: password accepted, issuing authorization code.");

        const url = new URL(pending.redirectUri);
        url.searchParams.set("code", code);
        if (pending.state) url.searchParams.set("state", pending.state);
        const redirectUrl = url.toString();

        return c.redirect(redirectUrl);
    });

    // --- Token endpoint ---

    app.post("/oauth/token", async (c) => {
        const body = await c.req.parseBody();
        const grantType = body["grant_type"] as string;
        console.log(`Auth: /oauth/token request grant_type=${JSON.stringify(grantType)}`);

        if (grantType === "authorization_code") {
            const code = body["code"] as string;
            const clientId = body["client_id"] as string;
            const codeVerifier = body["code_verifier"] as string;
            const redirectUri = body["redirect_uri"] as string;

            const pending = pendingAuths.get(code);
            if (!pending || Date.now() - pending.createdAt > PENDING_TTL_MS) {
                console.warn(
                    `Auth: /oauth/token invalid_grant. code_known=${!!pending} ` +
                    `expired=${pending ? Date.now() - pending.createdAt > PENDING_TTL_MS : "n/a"}`
                );
                if (pending) pendingAuths.delete(code);
                return c.json({ error: "invalid_grant" }, 400);
            }

            // The code is only redeemable once the password step succeeded.
            // It exists in pendingAuths from /oauth/authorize onward (and is
            // present in the authorize page HTML), so without this check the
            // password gate can be bypassed entirely.
            if (!pending.approved) {
                console.warn("Auth: /oauth/token invalid_grant. code not yet approved (password step not completed)");
                return c.json({ error: "invalid_grant", error_description: "authorization not approved" }, 400);
            }

            // Verify client_id matches the original request
            if (clientId !== pending.clientId) {
                console.warn(
                    `Auth: /oauth/token client_id mismatch. received=${JSON.stringify(clientId)} expected=${JSON.stringify(pending.clientId)}`
                );
                return c.json({ error: "invalid_grant", error_description: "client_id mismatch" }, 400);
            }

            // Verify redirect_uri matches the original request
            if (redirectUri !== pending.redirectUri) {
                console.warn(
                    `Auth: /oauth/token redirect_uri mismatch. received=${JSON.stringify(redirectUri)} expected=${JSON.stringify(pending.redirectUri)}`
                );
                return c.json({ error: "invalid_grant", error_description: "redirect_uri mismatch" }, 400);
            }

            // Verify PKCE
            if (pending.codeChallengeMethod === "S256") {
                const expected = createHash("sha256")
                    .update(codeVerifier)
                    .digest("base64url");
                if (expected !== pending.codeChallenge) {
                    console.warn("Auth: /oauth/token PKCE verification failed");
                    return c.json({ error: "invalid_grant", error_description: "PKCE verification failed" }, 400);
                }
            }

            pendingAuths.delete(code);
            console.log(`Auth: /oauth/token issuing access token client_id=${pending.clientId}`);

            const accessToken = randomBytes(32).toString("hex");
            const refreshToken = randomBytes(32).toString("hex");
            const record: TokenRecord = {
                accessToken,
                refreshToken,
                clientId: pending.clientId,
                expiresAt: Date.now() + TOKEN_EXPIRY_MS,
                refreshExpiresAt: Date.now() + REFRESH_EXPIRY_MS,
            };
            tokens.set(accessToken, record);
            refreshTokens.set(refreshToken, record);
            await persist();

            return c.json({
                access_token: accessToken,
                token_type: "Bearer",
                expires_in: TOKEN_EXPIRY_MS / 1000,
                refresh_token: refreshToken,
            });
        }

        if (grantType === "refresh_token") {
            const refreshToken = body["refresh_token"] as string;
            const old = refreshTokens.get(refreshToken);
            if (!old) {
                console.warn("Auth: /oauth/token refresh_token unknown");
                return c.json({ error: "invalid_grant" }, 400);
            }

            // Check refresh token expiry
            if (Date.now() > old.refreshExpiresAt) {
                tokens.delete(old.accessToken);
                refreshTokens.delete(refreshToken);
                console.log("Auth: refresh token expired, user must re-authenticate.");
                return c.json({ error: "invalid_grant", error_description: "Refresh token expired" }, 400);
            }

            tokens.delete(old.accessToken);
            refreshTokens.delete(refreshToken);

            const accessToken = randomBytes(32).toString("hex");
            const newRefreshToken = randomBytes(32).toString("hex");
            const record: TokenRecord = {
                accessToken,
                refreshToken: newRefreshToken,
                clientId: old.clientId,
                expiresAt: Date.now() + TOKEN_EXPIRY_MS,
                refreshExpiresAt: old.refreshExpiresAt, // keep original expiry
            };
            tokens.set(accessToken, record);
            refreshTokens.set(newRefreshToken, record);
            await persist();

            return c.json({
                access_token: accessToken,
                token_type: "Bearer",
                expires_in: TOKEN_EXPIRY_MS / 1000,
                refresh_token: newRefreshToken,
            });
        }

        console.warn(`Auth: /oauth/token unsupported_grant_type=${JSON.stringify(grantType)}`);
        return c.json({ error: "unsupported_grant_type" }, 400);
    });

    return {
        validateToken(authHeader: string | undefined): boolean {
            if (!authHeader?.startsWith("Bearer ")) return false;
            const token = authHeader.slice(7);
            const record = tokens.get(token);
            if (!record) return false;
            if (Date.now() > record.expiresAt) {
                tokens.delete(token);
                return false;
            }
            return true;
        },

        issuedToken(authHeader: string | undefined): boolean {
            if (!authHeader?.startsWith("Bearer ")) return false;
            const token = authHeader.slice(7);
            if (!/^[0-9a-f]{64}$/.test(token)) return false;
            if (tokens.has(token)) return true;
            // An expired access token leaves `tokens` but stays on its refresh
            // record until that refresh token is used or expires.
            for (const r of refreshTokens.values()) if (r.accessToken === token) return true;
            return false;
        },

        async saveTokens(): Promise<void> {
            await persist();
        },

        cleanup(): void {
            const now = Date.now();
            for (const [k, r] of tokens) { if (r.expiresAt <= now) tokens.delete(k); }
            for (const [k, r] of refreshTokens) { if (r.refreshExpiresAt <= now) refreshTokens.delete(k); }
            // Registered clients are NOT evicted here: AI clients cache their
            // client_id indefinitely and retry it after token expiry, so
            // dropping a registration means "Unknown client" until the user
            // deletes and re-adds the connector (issue #13). The clients map
            // is bounded at registration time instead.
        },

        async loadTokens(): Promise<boolean> {
            if (!persistPath) return false;
            try {
                const raw = await readFile(persistPath, "utf-8");
                const data = JSON.parse(raw);
                const now = Date.now();
                // Tokens were issued for the password they were saved with, so
                // changing MCP_AUTH_TOKEN signs every client out. Registrations
                // stay: clients keep their client_id and only log in again.
                // A file from before this check has none, and is kept.
                const check = data.passwordCheck;
                const changed = typeof check === "string" && !safeEqual(check, passwordCheck(password, check.split(":")[0]));
                if (changed) {
                    data.tokens = data.refreshTokens = {};
                    console.log("MCP_AUTH_TOKEN changed: saved OAuth tokens dropped, clients must sign in again.");
                }
                for (const [k, v] of Object.entries(data.tokens ?? {})) {
                    const record = v as TokenRecord;
                    if (record.accessToken && record.refreshToken && record.expiresAt > now) tokens.set(k, record);
                }
                for (const [k, v] of Object.entries(data.refreshTokens ?? {})) {
                    const record = v as TokenRecord;
                    if (record.accessToken && record.refreshToken && record.refreshExpiresAt > now) refreshTokens.set(k, record);
                }
                for (const [k, v] of Object.entries(data.clients ?? {})) {
                    const client = v as RegisteredClient;
                    if (client.clientId && client.redirectUris) clients.set(k, client);
                }
                // So going back to the old password doesn't bring them back.
                if (changed) await persist();
                console.log(`Auth tokens loaded from disk (${tokens.size} sessions).`);
                return tokens.size > 0;
            } catch {
                return false;
            }
        },
    };
}

function hostOf(uri: string): string {
    try {
        return new URL(uri).host;
    } catch {
        return uri;
    }
}

function renderPasswordPage(code: string, csrf: string, redirectHost: string, clientName: string | undefined, error?: string): string {
    const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const who = clientName ? `<b>${esc(clientName)}</b> (name self-reported)` : "An application";
    return `<!DOCTYPE html>
<html><head><title>Obsidian Sync MCP - Authorize</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
  body { font-family: system-ui; max-width: 400px; margin: 80px auto; padding: 0 20px; }
  h1 { font-size: 1.3em; }
  input[type=password] { width: 100%; padding: 10px; margin: 10px 0; box-sizing: border-box; font-size: 1em; }
  button { padding: 10px 20px; font-size: 1em; cursor: pointer; }
  .error { color: red; }
  .dest { background: #f3f3f3; padding: 8px 10px; border-radius: 6px; word-break: break-all; }
  .warn { color: #a15c00; }
</style></head>
<body>
  <h1>Obsidian Sync MCP</h1>
  <p>${who} is requesting access to your vault. After you approve, your browser will be sent to:</p>
  <p class="dest"><b>${esc(redirectHost)}</b></p>
  <p class="warn">Only enter your password if you recognize this destination. If you did not start this sign-in, close this page.</p>
  ${error ? `<p class="error">${esc(error)}</p>` : ""}
  <form method="POST" action="/oauth/approve" autocomplete="on">
    <input type="hidden" name="code" value="${code.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}">
    <input type="hidden" name="csrf" value="${csrf.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}">
    <input type="text" name="username" id="username" value="obsidian-sync-mcp" autocomplete="username" style="position:absolute;opacity:0;width:1px;height:1px;pointer-events:none">
    <input type="password" name="password" id="password" placeholder="Password" autocomplete="current-password" autofocus required>
    <br><button type="submit">Authorize</button>
  </form>
</body></html>`;
}
