# Security

This document describes the security posture of obsidian-sync-mcp.

---

## Authentication

### Password-gated OAuth 2.1

The server implements a self-contained OAuth 2.1 authorization server with PKCE. No third-party identity provider (Google, GitHub, etc.) is required. Users set a password via `MCP_AUTH_TOKEN` and enter it once when an agent connects.

- **OAuth 2.1 with PKCE (S256)** — authorization code flow with Proof Key for Code Exchange. Only S256 is accepted; plain PKCE and missing challenges are rejected.
- **Dynamic Client Registration (RFC 7591)** — agents register themselves automatically. No manual client setup.
- **Access tokens** expire after 1 hour. Agents refresh transparently — users don't re-enter the password.
- **Refresh tokens** expire after 14 days of inactivity (configurable via `MCP_REFRESH_DAYS`). After expiry, the user must re-authenticate.
- **Refresh token rotation** — each refresh issues a new refresh token and invalidates the old one. If a token is leaked and both parties try to refresh, the first one wins and the leaked token becomes invalid.
- **Every transport request is authenticated** — the token is checked on each request to the MCP endpoint (`POST`, `GET` and `DELETE`) and on the legacy `POST /messages`, so knowing a session ID gives no access.
- **Unauthenticated request bodies are not kept** — the token is checked before the body of a request to the MCP endpoint is read; a refused request's body is dropped and its connection closed within 10 seconds. The OAuth endpoints, which anyone can call, read at most 64 KB and close the connection on a larger body. An authenticated client can still send a large body to the MCP endpoint, and it is read into memory: `write_attachment` sends files of up to `ATTACHMENT_INLINE_MAX_BYTES` as base64.
- **No auth mode** — when `MCP_AUTH_TOKEN` is not set, the server runs without authentication. Intended for local testing or use behind a private network.
- **Browser-attack protection (no auth mode)** — with no token, the server validates both the HTTP `Host` and `Origin` headers and rejects any request whose host/origin is not `localhost`/`127.0.0.1`/`::1` (extend with `MCP_ALLOWED_HOSTS`, comma-separated). The `Host` check blocks DNS rebinding (CWE-350) — a loopback bind alone does **not** stop this, since the browser sends the attacker's hostname in `Host`. The `Origin` check blocks the simpler variant where a page directly fetches `http://127.0.0.1:<port>/mcp`: that request has a genuine loopback `Host` but carries a cross-origin `Origin`, and the transport's wildcard CORS would otherwise expose the response. Non-browser MCP clients (CLI, desktop apps) send no `Origin`, so they are unaffected. These checks block *browser*-delivered attacks only: a direct non-browser network client can still forge both headers, so on an untrusted network set `MCP_AUTH_TOKEN`. When a token is set, no host/origin check is needed — a bearer token is not attached by browsers.

### Brute-force protection

- **Rate limiting with exponential backoff** — after 5 failed password attempts, the server locks out for 5 seconds. Each subsequent lockout doubles: 10s, 20s, 40s, 80s, and so on.
- **No counter reset on lockout** — the failed attempt counter persists across lockouts. Only a successful login resets it.
- **All failed attempts are logged** with attempt count for monitoring.
- **The static Bearer route is covered too** — `Authorization: Bearer <MCP_AUTH_TOKEN>` on the MCP endpoint accepts the same secret, so it has the same kind of limit: after 5 wrong tokens it refuses the static token, right or wrong (`401` with `Retry-After` and "Too many failed attempts"), for 5 seconds, and every further wrong token locks it again for twice as long, up to about 43 minutes. Every failure and lockout is logged; requests refused during a lockout aren't, so an attack can't flood the log. While locked, the token isn't checked at all. Each hour without a failure lowers the lockout one step, but the count never resets, not even on a correct token. Its counter is separate from the login page's, so guessing on one can't lock the other; each allows about 1.4 guesses an hour in the long run.
- **OAuth clients aren't affected** — OAuth-issued tokens keep working during a lockout, and an expired one a client sends before refreshing isn't counted. Neither is a 64-hex value when `MCP_AUTH_TOKEN` isn't one (it can't match; typically a token the server lost on a redeploy), so its client gets a `401` and logs in again. With a 64-hex `MCP_AUTH_TOKEN` such tokens do count, so after a redeploy that loses the saved tokens, reconnecting OAuth clients can briefly lock out static-token clients (the OAuth clients themselves still log in again). Anyone who can reach the server can lock out static-token clients, and so can a forgotten client still using an old token: the log names each failure.
- **Use a long random `MCP_AUTH_TOKEN`** (for example `openssl rand -base64 32`) when the server is reachable from the internet. The lockout slows guessing; it doesn't make a short password safe.

### Token security

- **Timing-safe comparison** — both password and CSRF token comparisons use `crypto.timingSafeEqual` to prevent timing side-channel attacks.
- **CSRF protection** — the OAuth approval form includes a per-request CSRF token. Submissions without a valid token are rejected.
- **Redirect URI validation** — the `/oauth/authorize` endpoint validates that the `redirect_uri` matches what the client registered, preventing authorization code theft via open redirect.
- **Changing the password signs everyone out** — tokens are saved with a salted scrypt hash of `MCP_AUTH_TOKEN`. When the server starts with a different one, it drops them, so rotating a leaked password also ends the sessions opened with it. A copy of that file allows offline guessing of the password, one more reason for a long random token. The first start after upgrading from a version without this check keeps the saved sessions, since there is nothing to compare with yet.
- **Token persistence** — OAuth clients and tokens are persisted to disk whenever they change (registration, code exchange, refresh), on clean shutdown and every 5 minutes, and loaded on restart, so sessions survive server restarts and deploys. Files are stored in `DATA_DIR/<vault-hash>/` with `0600` permissions (owner-only). Defaults to `~/.obsidian-mcp/` locally, or the persistent volume on Fly.io. Each vault gets an isolated subdirectory.

---

## CouchDB

### Access control

- **`require_valid_user = true`** on both `[chttpd]` and `[chttpd_auth]` — every CouchDB request requires valid credentials, including the admin UI (`/_utils`).
- **Separate credentials** — CouchDB credentials (for LiveSync sync) and the MCP auth token (for agent access) are independent. Rotating one doesn't affect the other.
- **Least-privilege LiveSync user (recommended)** — set `LIVESYNC_USER` and `LIVESYNC_PASSWORD` to create a non-admin CouchDB user restricted to the vault database only. If LiveSync credentials are compromised, the attacker cannot access CouchDB admin functions (delete databases, change config, create users). Without this, LiveSync uses the admin account.
- **Credentials from environment** — CouchDB admin password is set via `COUCHDB_PASSWORD` environment variable, never hardcoded. Docker Compose refuses to start without it.

### Network

- **TLS via Fly.io** — both the MCP server (port 8787) and CouchDB (port 5984) are served through Fly.io's TLS proxy. No plaintext traffic on the public internet.
- **HTTPS warning** — when `MCP_AUTH_TOKEN` is set and `BASE_URL` doesn't start with `https://` (and isn't localhost), the server logs a warning at startup.
- **The `/open` page is public** — note links can point at `BASE_URL/open#vault=...&file=...` (see `NOTE_LINKS`). The route has no auth, in every mode, because it serves only a fixed page and no vault data. The note's vault and path are in the URL fragment, which browsers never send to the server, so they don't show up in its logs or in a proxy's. The page's script reads only `vault` and `file` and builds nothing but an `obsidian://open?vault=...&file=...` link from them, so it can't redirect anywhere else or start other Obsidian actions; the values reach the page only as the link's `href`, never as HTML. It is served with a CSP that allows only its own inline script and style (by hash), `frame-ancestors 'none'`, `nosniff` and `Referrer-Policy: no-referrer`. Anyone who knows the server's URL can see that the page exists; it tells them nothing about the vault.
- **CORS restricted** — CouchDB CORS is limited to Obsidian app origins (`app://obsidian.md`, `capacitor://localhost`) and `http://localhost`.

---

## Filesystem (local mode)

- **Path traversal prevention** — all file operations resolve the full path and verify it stays within the vault root directory. Attempts to access `../` or absolute paths outside the vault throw an error before any I/O occurs.
- **Symlink resolution** — `fs.realpath()` resolves symlinks before the path check. A symlink inside the vault pointing to `/etc/passwd` is caught because the resolved path falls outside the vault root. A dangling symlink (one whose target doesn't exist yet) can't be resolved, so a write through one, or through a dangling symlinked directory, is refused instead of creating the target outside the vault. The resolved path must also pass the same checks as the name, so a symlink inside the vault can't point a note or attachment operation at a dot-folder file such as `.obsidian/`, or an attachment operation at a note. The attachment tools refuse to write, delete or move a symlink itself and only read through it; a symlink swapped in after that check is replaced by the write (files are written to a temporary file and renamed into place), never followed, and `list_attachments` leaves out symlinks that resolve outside the vault or to a file that isn't an attachment.

---

## Data handling

- **E2E encryption supported** — when `COUCHDB_PASSPHRASE` is set, the server decrypts and encrypts vault data using the same scheme as Self-hosted LiveSync. Data is encrypted at rest in CouchDB.
- **Independent ID derivation key** — for vaults created with LiveSync 1.0.33+ and path obfuscation, `COUCHDB_ID_DERIVATION_KEY` (the LiveSync recovery code) lets the server map obfuscated paths to document IDs. Treat it as a secret: it is read only from the environment, and is never logged or written to disk.
- **Hidden folders (`READ_FOLDERS`)** — a path outside the readable folders is treated as absent. It is enforced below the tools: a wrapper around the vault answers reads of hidden paths as "not found" without looking them up and refuses writes, and the metadata and search index never takes a hidden path in. In CouchDB mode the change feed drops a hidden file by its path, before its contents are fetched or decrypted. Metadata of a folder hidden later is removed from the persisted index at the next start. Refusals and tool descriptions don't name hidden folders. In local mode anything reached through a symlink is hidden too, since the check sees the requested path; hard links can't be detected. The server process itself keeps access to the whole vault. `src/read-scope-leak.test.ts` runs every tool against a vault with hidden files and one without them, and requires the same answers.
- **Attachments are opt-in** — with `ATTACHMENTS_ENABLED` unset (the default) no attachment tools or upload endpoint exist. When enabled, attachment paths pass the same checks as note paths (no `..`, `:`, or dot-folders such as `.obsidian/`) plus an extension allowlist of binary media types, so text formats like `.md`, `.svg`, `.html`, `.js` and `.json` can never be written through them. The upload endpoint has no auth of its own: each URL carries a 32-byte random token that is valid for one upload, one path and a few minutes (a request refused from its `Content-Length` alone does not use it up), and the body is cut off at `ATTACHMENT_MAX_BYTES` while it is read. Treat an upload URL like a short-lived credential. Uploads are buffered in memory: at most 100 uploads can be pending or still being received, so the worst case is 100 × `ATTACHMENT_MAX_BYTES` in flight at once (2 GB at the 20 MB default), and about twice that in CouchDB mode, where the bytes are copied again to build the LiveSync entry. A CouchDB-mode `move_attachment` also loads the file, so it refuses files over `ATTACHMENT_MAX_BYTES`. Lower the limit on a small host. Attachment contents are never returned to the model, and never read for indexing: the metadata index stores only each attachment's path, size and modification time (persisted and encrypted like the note metadata below), and only while `ATTACHMENTS_ENABLED` is on.
- **Plugins are opt-in** — with `PLUGINS` unset (the default) no plugin file is read. A plugin is code that runs inside the server process with its rights: it can read the environment (CouchDB credentials and passphrase included), the data directory and the network, and the `READ_ONLY` / `READ_FOLDERS` / `WRITE_FOLDERS` checks on `ctx.vault` don't bind code that goes around it. Name the plugins in `PLUGINS` rather than using `all`, which runs anything placed in the plugin directory, and keep that directory writable only by whoever deploys the server. The server refuses a plugin directory, or a plugin file it resolves to, inside `VAULT_PATH`, and never loads plugins from the `/tmp` fallback data directory. Plugins can't register a built-in tool's name, even one that is switched off, or add tools after startup. Agents have no tool to write or load plugins.
- **Metadata index** — the server keeps a metadata index (note paths, modification times, tags and links) for `list_notes`, `list_tags` and backlinks. It is persisted to `DATA_DIR/<vault-hash>/search-index.json` with `0600` permissions and, when `COUCHDB_PASSPHRASE` is set, encrypted at rest with AES-256-GCM (key derived from the passphrase with scrypt). Without a passphrase it is stored in plaintext. Note content is never written to disk.
- **Search result cap** — `search_notes` returns at most 20 hits with one context line each (never a note body) and accepts at most 20 terms of at most 200 characters each, preventing large responses from exhausting memory or leaking excessive content.
- **Note text held in memory** — for `search_notes`, the server keeps the full decrypted text of every note (of every readable note when `READ_FOLDERS` is set) in process memory for its whole lifetime (rebuilt from the vault at startup, updated on every change). With E2E encryption on, that plaintext therefore sits in the server's memory: anyone who can read that process's memory (a core dump, a swap file, a debugger, a compromised host) can read those notes.

---

## Graceful shutdown

- The server handles `SIGTERM` and `SIGINT` signals, cleanly closing the CouchDB connection before exiting. Prevents data corruption on container stop.

---

## Reporting vulnerabilities

If you find a security issue, please open a GitHub issue or email the maintainer directly. Do not open a public issue for critical vulnerabilities — use private disclosure.
