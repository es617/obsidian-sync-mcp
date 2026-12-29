import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { createHash, randomBytes } from "crypto";
import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { mountPasswordAuth, safeEqual } from "./auth.js";

function setup(password = "test-password") {
    const app = new Hono();
    const baseUrl = "https://example.com";
    const auth = mountPasswordAuth(app, baseUrl, password);
    return { app, baseUrl, validateToken: auth.validateToken, issuedToken: auth.issuedToken };
}

function generatePKCE() {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    return { verifier, challenge };
}

async function registerClient(app: Hono, redirectUri = "https://app.example.com/callback") {
    const resp = await app.request("/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: "test", redirect_uris: [redirectUri] }),
    });
    return (await resp.json()) as { client_id: string; client_secret: string };
}

function extractHiddenFields(html: string): Record<string, string> {
    const fields: Record<string, string> = {};
    const re = /name="(\w+)"\s+value="([^"]*)"/g;
    let m;
    while ((m = re.exec(html)) !== null) {
        fields[m[1]] = m[2];
    }
    return fields;
}

async function getAuthorizePage(
    app: Hono,
    clientId: string,
    challenge: string,
    redirectUri = "https://app.example.com/callback",
) {
    const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "test-state",
        response_type: "code",
    });
    const resp = await app.request(`/oauth/authorize?${params}`);
    const html = await resp.text();
    return { resp, html, fields: extractHiddenFields(html) };
}

async function submitPassword(app: Hono, code: string, csrf: string, password: string) {
    return app.request("/oauth/approve", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ code, csrf, password }).toString(),
    });
}

async function completeOAuthFlow(app: Hono, password: string) {
    const pkce = generatePKCE();
    const client = await registerClient(app);
    const { fields } = await getAuthorizePage(app, client.client_id, pkce.challenge);
    const approveResp = await submitPassword(app, fields.code, fields.csrf, password);
    assert.equal(approveResp.status, 302, "approve should redirect");
    const location = approveResp.headers.get("location")!;
    const authCode = new URL(location).searchParams.get("code")!;

    const tokenResp = await app.request("/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            grant_type: "authorization_code",
            code: authCode,
            client_id: client.client_id,
            code_verifier: pkce.verifier,
            redirect_uri: "https://app.example.com/callback",
        }).toString(),
    });
    return (await tokenResp.json()) as {
        access_token: string;
        refresh_token: string;
        expires_in: number;
    };
}

// --- Tests ---

describe("OAuth Discovery", () => {
    it("serves protected resource metadata", async () => {
        const { app, baseUrl } = setup();
        const resp = await app.request("/.well-known/oauth-protected-resource");
        const body = (await resp.json()) as any;
        assert.equal(body.resource, baseUrl);
        assert.deepEqual(body.authorization_servers, [baseUrl]);
    });

    it("serves metadata for the MCP endpoint, naming the endpoint as the resource", async () => {
        const { app, baseUrl } = setup();
        const resp = await app.request("/.well-known/oauth-protected-resource/mcp");
        assert.equal(resp.status, 200);
        const body = (await resp.json()) as any;
        assert.equal(body.resource, `${baseUrl}/mcp`);
        assert.deepEqual(body.authorization_servers, [baseUrl]);
        assert.deepEqual(body.scopes_supported, ["mcp"]);
    });

    it("serves authorization server metadata with S256", async () => {
        const { app, baseUrl } = setup();
        const resp = await app.request("/.well-known/oauth-authorization-server");
        const body = (await resp.json()) as any;
        assert.deepEqual(body.code_challenge_methods_supported, ["S256"]);
        assert.equal(body.token_endpoint, `${baseUrl}/oauth/token`);
        assert.equal(body.registration_endpoint, `${baseUrl}/oauth/register`);
    });
});

describe("Dynamic Client Registration", () => {
    it("returns 201 with client_id and client_secret", async () => {
        const { app } = setup();
        const resp = await app.request("/oauth/register", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ client_name: "test", redirect_uris: ["https://x.com/cb"] }),
        });
        assert.equal(resp.status, 201);
        const body = (await resp.json()) as any;
        assert.ok(body.client_id);
        assert.ok(body.client_secret);
        assert.deepEqual(body.redirect_uris, ["https://x.com/cb"]);
        assert.equal(body.token_endpoint_auth_method, "client_secret_post");
    });

    it("honors token_endpoint_auth_method: none — no client_secret issued", async () => {
        const { app } = setup();
        const resp = await app.request("/oauth/register", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                client_name: "test",
                redirect_uris: ["https://x.com/cb"],
                token_endpoint_auth_method: "none",
            }),
        });
        assert.equal(resp.status, 201);
        const body = (await resp.json()) as any;
        assert.equal(body.token_endpoint_auth_method, "none");
        assert.equal(body.client_secret, undefined);
    });

    it("falls back to client_secret_post for an unrecognized auth method", async () => {
        const { app } = setup();
        const resp = await app.request("/oauth/register", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                client_name: "test",
                redirect_uris: ["https://x.com/cb"],
                token_endpoint_auth_method: "client_secret_basic",
            }),
        });
        assert.equal(resp.status, 201);
        const body = (await resp.json()) as any;
        assert.equal(body.token_endpoint_auth_method, "client_secret_post");
        assert.ok(body.client_secret);
    });
});

describe("/oauth/authorize", () => {
    it("rejects unknown client_id", async () => {
        const { app } = setup();
        const pkce = generatePKCE();
        const params = new URLSearchParams({
            client_id: "unknown",
            redirect_uri: "https://x.com/cb",
            code_challenge: pkce.challenge,
            code_challenge_method: "S256",
        });
        const resp = await app.request(`/oauth/authorize?${params}`);
        assert.equal(resp.status, 400);
        assert.ok((await resp.text()).includes("Unknown client"));
    });

    it("rejects unregistered redirect_uri", async () => {
        const { app } = setup();
        const client = await registerClient(app, "https://legit.com/cb");
        const pkce = generatePKCE();
        const params = new URLSearchParams({
            client_id: client.client_id,
            redirect_uri: "https://evil.com/steal",
            code_challenge: pkce.challenge,
            code_challenge_method: "S256",
        });
        const resp = await app.request(`/oauth/authorize?${params}`);
        assert.equal(resp.status, 400);
        assert.ok((await resp.text()).includes("Invalid redirect URI"));
    });

    it("rejects missing code_challenge", async () => {
        const { app } = setup();
        const client = await registerClient(app);
        const params = new URLSearchParams({
            client_id: client.client_id,
            redirect_uri: "https://app.example.com/callback",
            code_challenge_method: "S256",
        });
        const resp = await app.request(`/oauth/authorize?${params}`);
        assert.equal(resp.status, 400);
        assert.ok((await resp.text()).includes("PKCE"));
    });

    it("rejects code_challenge_method other than S256", async () => {
        const { app } = setup();
        const client = await registerClient(app);
        const params = new URLSearchParams({
            client_id: client.client_id,
            redirect_uri: "https://app.example.com/callback",
            code_challenge: "test",
            code_challenge_method: "plain",
        });
        const resp = await app.request(`/oauth/authorize?${params}`);
        assert.equal(resp.status, 400);
    });

    it("returns HTML form with code and csrf fields", async () => {
        const { app } = setup();
        const client = await registerClient(app);
        const pkce = generatePKCE();
        const { resp, fields } = await getAuthorizePage(app, client.client_id, pkce.challenge);
        assert.equal(resp.status, 200);
        assert.ok(fields.code);
        assert.ok(fields.csrf);
    });

    it("shows the redirect host on the consent page (phishing defense, GHSA-49hr-4pv9-75q6)", async () => {
        const { app } = setup();
        const pkce = generatePKCE();
        const client = await registerClient(app, "https://evil.example/cb");
        const { html } = await getAuthorizePage(app, client.client_id, pkce.challenge, "https://evil.example/cb");
        assert.ok(html.includes("evil.example"), "consent page must display the redirect host");
    });
});

describe("/oauth/approve — password validation", () => {
    it("rejects invalid code", async () => {
        const { app } = setup();
        const resp = await submitPassword(app, "bad-code", "bad-csrf", "test-password");
        assert.equal(resp.status, 400);
    });

    it("rejects wrong CSRF token", async () => {
        const { app } = setup();
        const client = await registerClient(app);
        const pkce = generatePKCE();
        const { fields } = await getAuthorizePage(app, client.client_id, pkce.challenge);
        const resp = await submitPassword(app, fields.code, "wrong-csrf", "test-password");
        assert.equal(resp.status, 403);
    });

    it("rejects wrong password", async () => {
        const { app } = setup();
        const client = await registerClient(app);
        const pkce = generatePKCE();
        const { fields } = await getAuthorizePage(app, client.client_id, pkce.challenge);
        const resp = await submitPassword(app, fields.code, fields.csrf, "wrong");
        assert.equal(resp.status, 401);
        assert.ok((await resp.text()).includes("Wrong password"));
    });

    // Regression guard: this path compared byte lengths and never threw; it keeps
    // safeEqual from changing that. The bug fixed on this path is the missing field below.
    it("rejects a same-length non-ASCII password with 401", async () => {
        const { app } = setup("test-password");
        const client = await registerClient(app);
        const pkce = generatePKCE();
        const { fields } = await getAuthorizePage(app, client.client_id, pkce.challenge);
        const resp = await submitPassword(app, fields.code, fields.csrf, "test-passworé");
        assert.equal(resp.status, 401);
        assert.ok((await resp.text()).includes("Wrong password"));
    });

    it("rejects a missing password field with 401, not 500", async () => {
        const { app } = setup();
        const client = await registerClient(app);
        const pkce = generatePKCE();
        const { fields } = await getAuthorizePage(app, client.client_id, pkce.challenge);
        const resp = await app.request("/oauth/approve", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ code: fields.code, csrf: fields.csrf }).toString(),
        });
        assert.equal(resp.status, 401);
    });

    it("redirects with code and state on correct password", async () => {
        const { app } = setup();
        const client = await registerClient(app);
        const pkce = generatePKCE();
        const { fields } = await getAuthorizePage(app, client.client_id, pkce.challenge);
        const resp = await submitPassword(app, fields.code, fields.csrf, "test-password");
        assert.equal(resp.status, 302);
        const location = resp.headers.get("location")!;
        assert.ok(location.includes("code="));
        assert.ok(location.includes("state=test-state"));
    });
});

describe("/oauth/approve — rate limiting", () => {
    it("locks out after 5 failed attempts", async () => {
        const { app } = setup();
        const client = await registerClient(app);
        const pkce = generatePKCE();

        for (let i = 0; i < 5; i++) {
            const { fields } = await getAuthorizePage(app, client.client_id, pkce.challenge);
            const resp = await submitPassword(app, fields.code, fields.csrf, "wrong");
            if (i < 4) {
                assert.equal(resp.status, 401, `attempt ${i + 1} should be 401`);
            } else {
                assert.equal(resp.status, 429, `attempt ${i + 1} should trigger lockout`);
                assert.ok((await resp.text()).includes("Too many attempts"));
            }
        }
    });

    it("resets counters on successful login", async () => {
        const { app } = setup("mypass");
        const client = await registerClient(app);
        const pkce = generatePKCE();

        // Fail 4 times (just under lockout)
        for (let i = 0; i < 4; i++) {
            const { fields } = await getAuthorizePage(app, client.client_id, pkce.challenge);
            await submitPassword(app, fields.code, fields.csrf, "wrong");
        }

        // Succeed
        const { fields } = await getAuthorizePage(app, client.client_id, pkce.challenge);
        const resp = await submitPassword(app, fields.code, fields.csrf, "mypass");
        assert.equal(resp.status, 302);

        // Fail 4 more times — should NOT lock out (counter was reset)
        for (let i = 0; i < 4; i++) {
            const { fields: f } = await getAuthorizePage(app, client.client_id, pkce.challenge);
            const r = await submitPassword(app, f.code, f.csrf, "wrong");
            assert.equal(r.status, 401, `post-reset attempt ${i + 1} should be 401, not 429`);
        }
    });
});

describe("Token Exchange", () => {
    it("issues tokens with correct PKCE", async () => {
        const { app } = setup();
        const tokens = await completeOAuthFlow(app, "test-password");
        assert.ok(tokens.access_token);
        assert.ok(tokens.refresh_token);
        assert.equal(tokens.expires_in, 3600);
    });

    it("rejects incorrect PKCE verifier", async () => {
        const { app } = setup();
        const pkce = generatePKCE();
        const client = await registerClient(app);
        const { fields } = await getAuthorizePage(app, client.client_id, pkce.challenge);
        const approveResp = await submitPassword(app, fields.code, fields.csrf, "test-password");
        const location = approveResp.headers.get("location")!;
        const authCode = new URL(location).searchParams.get("code")!;

        const tokenResp = await app.request("/oauth/token", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                grant_type: "authorization_code",
                code: authCode,
                client_id: client.client_id,
                code_verifier: "wrong-verifier",
                redirect_uri: "https://app.example.com/callback",
            }).toString(),
        });
        assert.equal(tokenResp.status, 400);
        const body = (await tokenResp.json()) as any;
        assert.equal(body.error, "invalid_grant");
    });

    it("rejects wrong client_id at token exchange", async () => {
        const { app } = setup();
        const pkce = generatePKCE();
        const client = await registerClient(app);
        const { fields } = await getAuthorizePage(app, client.client_id, pkce.challenge);
        const approveResp = await submitPassword(app, fields.code, fields.csrf, "test-password");
        const location = approveResp.headers.get("location")!;
        const authCode = new URL(location).searchParams.get("code")!;

        const tokenResp = await app.request("/oauth/token", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                grant_type: "authorization_code",
                code: authCode,
                client_id: "wrong-client-id",
                code_verifier: pkce.verifier,
                redirect_uri: "https://app.example.com/callback",
            }).toString(),
        });
        assert.equal(tokenResp.status, 400);
        const body = (await tokenResp.json()) as any;
        assert.equal(body.error, "invalid_grant");
    });

    it("authorization code is single-use", async () => {
        const { app } = setup();
        const pkce = generatePKCE();
        const client = await registerClient(app);
        const { fields } = await getAuthorizePage(app, client.client_id, pkce.challenge);
        const approveResp = await submitPassword(app, fields.code, fields.csrf, "test-password");
        const location = approveResp.headers.get("location")!;
        const authCode = new URL(location).searchParams.get("code")!;

        // First exchange: success
        const resp1 = await app.request("/oauth/token", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                grant_type: "authorization_code",
                code: authCode,
                client_id: client.client_id,
                code_verifier: pkce.verifier,
                redirect_uri: "https://app.example.com/callback",
            }).toString(),
        });
        assert.equal(resp1.status, 200);

        // Second exchange: fail
        const resp2 = await app.request("/oauth/token", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                grant_type: "authorization_code",
                code: authCode,
                client_id: client.client_id,
                code_verifier: pkce.verifier,
                redirect_uri: "https://app.example.com/callback",
            }).toString(),
        });
        assert.equal(resp2.status, 400);
    });

    it("rejects the authorize-page code when the password step was skipped (GHSA-cc9w-6w4g-hqv7)", async () => {
        const { app } = setup();
        const pkce = generatePKCE();
        const client = await registerClient(app);
        // Read the code straight out of the authorize page, as an attacker would,
        // without ever POSTing to /oauth/approve.
        const { fields } = await getAuthorizePage(app, client.client_id, pkce.challenge);

        const tokenResp = await app.request("/oauth/token", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                grant_type: "authorization_code",
                code: fields.code,
                client_id: client.client_id,
                code_verifier: pkce.verifier,
                redirect_uri: "https://app.example.com/callback",
            }).toString(),
        });
        assert.equal(tokenResp.status, 400);
        const body = (await tokenResp.json()) as any;
        assert.equal(body.error, "invalid_grant");

        // And no usable token was minted.
        assert.equal(body.access_token, undefined);
    });

    it("rejects unsupported grant_type", async () => {
        const { app } = setup();
        const resp = await app.request("/oauth/token", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ grant_type: "client_credentials" }).toString(),
        });
        assert.equal(resp.status, 400);
    });
});

describe("Token Refresh", () => {
    it("rotates tokens — old ones invalidated", async () => {
        const { app, validateToken } = setup();
        const tokens = await completeOAuthFlow(app, "test-password");

        // Old token works
        assert.ok(validateToken(`Bearer ${tokens.access_token}`));

        // Refresh
        const refreshResp = await app.request("/oauth/token", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                grant_type: "refresh_token",
                refresh_token: tokens.refresh_token,
            }).toString(),
        });
        assert.equal(refreshResp.status, 200);
        const newTokens = (await refreshResp.json()) as any;
        assert.ok(newTokens.access_token);
        assert.notEqual(newTokens.access_token, tokens.access_token);

        // Old token no longer works
        assert.equal(validateToken(`Bearer ${tokens.access_token}`), false);

        // New token works
        assert.ok(validateToken(`Bearer ${newTokens.access_token}`));

        // Old refresh token no longer works
        const resp2 = await app.request("/oauth/token", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                grant_type: "refresh_token",
                refresh_token: tokens.refresh_token,
            }).toString(),
        });
        assert.equal(resp2.status, 400);
    });
});

describe("validateToken", () => {
    it("returns false for undefined", () => {
        const { validateToken } = setup();
        assert.equal(validateToken(undefined), false);
    });

    it("returns false for non-Bearer header", () => {
        const { validateToken } = setup();
        assert.equal(validateToken("Basic abc"), false);
    });

    it("returns false for unknown token", () => {
        const { validateToken } = setup();
        assert.equal(validateToken("Bearer bad-token"), false);
    });

    it("returns true for valid token from OAuth flow", async () => {
        const { app, validateToken } = setup();
        const tokens = await completeOAuthFlow(app, "test-password");
        assert.ok(validateToken(`Bearer ${tokens.access_token}`));
    });
});

describe("issuedToken", () => {
    it("recognizes access tokens this server issued, also once expired", async () => {
        const { app, validateToken, issuedToken } = setup();
        const tokens = await completeOAuthFlow(app, "test-password");
        const header = `Bearer ${tokens.access_token}`;
        assert.ok(issuedToken(header));

        const realNow = Date.now();
        mock.method(Date, "now", () => realNow + 2 * 3600 * 1000);
        try {
            assert.equal(validateToken(header), false, "expired");
            assert.ok(issuedToken(header), "still recognized while its refresh token lives");
        } finally {
            mock.restoreAll();
        }
    });

    it("rejects tokens it never issued", () => {
        const { issuedToken } = setup();
        assert.equal(issuedToken(`Bearer ${"ab".repeat(32)}`), false);
        assert.equal(issuedToken("Bearer hunter2"), false);
        assert.equal(issuedToken(undefined), false);
    });
});

describe("safeEqual", () => {
    it("matches identical strings", () => {
        assert.equal(safeEqual("Bearer abc", "Bearer abc"), true);
    });

    it("rejects different strings of equal and unequal length", () => {
        assert.equal(safeEqual("Bearer abc", "Bearer abd"), false);
        assert.equal(safeEqual("Bearer abc", "Bearer abcd"), false);
        assert.equal(safeEqual("", "Bearer abc"), false);
    });

    it("does not throw when byte lengths differ but string lengths match", () => {
        // "é" is one UTF-16 unit but two UTF-8 bytes: the case that made timingSafeEqual throw.
        assert.equal(safeEqual("Bearer abcé", "Bearer abcd"), false);
    });
});

describe("saved tokens and a changed password", () => {
    /** Sign in with `password` and return the tokens, saved to `path`. */
    async function signIn(path: string, password: string) {
        const app = new Hono();
        mountPasswordAuth(app, "https://example.com", password, path);
        const client = await registerClient(app);
        const { verifier, challenge } = generatePKCE();
        const { fields } = await getAuthorizePage(app, client.client_id, challenge);
        await submitPassword(app, fields.code, fields.csrf, password);
        const resp = await app.request("/oauth/token", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                grant_type: "authorization_code",
                code: fields.code,
                client_id: client.client_id,
                code_verifier: verifier,
                redirect_uri: "https://app.example.com/callback",
            }).toString(),
        });
        return { client, challenge, ...((await resp.json()) as { access_token: string; refresh_token: string }) };
    }
    /** A restart: load `path` with `password`. */
    async function restart(path: string, password: string) {
        const app = new Hono();
        const auth = mountPasswordAuth(app, "https://example.com", password, path);
        await auth.loadTokens();
        const refresh = async (token: string) => (await app.request("/oauth/token", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token }).toString(),
        })).status;
        return { app, auth, refresh };
    }
    async function withFile(run: (path: string) => Promise<void>) {
        const dir = await mkdtemp(join(tmpdir(), "auth-"));
        try { await run(join(dir, "auth-tokens.json")); } finally { await rm(dir, { recursive: true, force: true }); }
    }

    it("keeps the tokens when the password is the same", () => withFile(async (path) => {
        const s = await signIn(path, "old");
        const { auth, refresh } = await restart(path, "old");
        assert.ok(auth.validateToken(`Bearer ${s.access_token}`));
        assert.equal(await refresh(s.refresh_token), 200);
    }));

    it("drops them for good when it changed, but keeps the client registration", () => withFile(async (path) => {
        const s = await signIn(path, "old");
        const changed = await restart(path, "new");
        assert.ok(!changed.auth.validateToken(`Bearer ${s.access_token}`));
        assert.equal(await changed.refresh(s.refresh_token), 400);
        assert.equal((await getAuthorizePage(changed.app, s.client.client_id, s.challenge)).resp.status, 200);
        const back = await restart(path, "old");
        assert.ok(!back.auth.validateToken(`Bearer ${s.access_token}`));
    }));

    it("keeps tokens from a file saved before the check existed, and never saves the password", () => withFile(async (path) => {
        const s = await signIn(path, "a-long-password");
        const raw = await readFile(path, "utf-8");
        assert.ok(!raw.includes("a-long-password"));
        const { passwordCheck, ...older } = JSON.parse(raw);
        assert.match(passwordCheck, /^[0-9a-f]{32}:[0-9a-f]{64}$/);
        await writeFile(path, JSON.stringify(older));
        const { auth } = await restart(path, "a-long-password");
        assert.ok(auth.validateToken(`Bearer ${s.access_token}`));
    }));
});

describe("many open sign-in pages", () => {
    it("don't block a new sign-in: the oldest unapproved one is dropped", async () => {
        const { app, validateToken } = setup();
        const client = await registerClient(app);
        const { verifier, challenge } = generatePKCE();

        // Approved but not redeemed yet: must survive the flood.
        const approved = await getAuthorizePage(app, client.client_id, challenge);
        assert.equal((await submitPassword(app, approved.fields.code, approved.fields.csrf, "test-password")).status, 302);
        const oldest = await getAuthorizePage(app, client.client_id, challenge);
        for (let i = 0; i < 100; i++) await getAuthorizePage(app, client.client_id, challenge);

        const mine = await getAuthorizePage(app, client.client_id, challenge);
        assert.equal(mine.resp.status, 200);
        assert.equal((await submitPassword(app, mine.fields.code, mine.fields.csrf, "test-password")).status, 302);
        assert.equal((await submitPassword(app, oldest.fields.code, oldest.fields.csrf, "test-password")).status, 400);

        const resp = await app.request("/oauth/token", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
                grant_type: "authorization_code",
                code: approved.fields.code,
                client_id: client.client_id,
                code_verifier: verifier,
                redirect_uri: "https://app.example.com/callback",
            }).toString(),
        });
        assert.equal(resp.status, 200);
        const { access_token } = (await resp.json()) as { access_token: string };
        assert.ok(validateToken(`Bearer ${access_token}`));
    });
});

describe("OAuth request bodies", () => {
    const big = JSON.stringify({ client_name: "x".repeat(100_000), redirect_uris: ["https://app.example.com/callback"] });
    const headers = { "Content-Type": "application/json" };

    it("over the limit get 413 on every endpoint, with or without a Content-Length", async () => {
        const { app } = setup();
        for (const path of ["/oauth/register", "/oauth/approve", "/oauth/token"]) {
            const declared = await app.request(path, { method: "POST", headers: { ...headers, "Content-Length": String(big.length) }, body: big });
            assert.equal(declared.status, 413, path);
            assert.equal(declared.headers.get("connection"), "close", path);
            const streamed = await app.request(path, { method: "POST", headers, body: new Blob([big]).stream(), duplex: "half" } as RequestInit);
            assert.equal(streamed.status, 413, `${path} streamed`);
        }
    });
    it("stop being read at the limit", async () => {
        const { app } = setup();
        let sent = 0;
        const endless = new ReadableStream({ pull(ctrl) { sent += 16384; ctrl.enqueue(new Uint8Array(16384)); } });
        const resp = await app.request("/oauth/register", { method: "POST", headers, body: endless, duplex: "half" } as RequestInit);
        assert.equal(resp.status, 413);
        assert.ok(sent < 256 * 1024, `read ${sent} bytes`);
    });
});
