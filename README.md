# Obsidian Sync MCP

<!-- mcp-name: io.github.es617/obsidian-sync-mcp -->

![MCP](https://img.shields.io/badge/MCP-compatible-blue)
![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)
![Node](https://img.shields.io/badge/node-22%2B-green.svg)
![TypeScript](https://img.shields.io/badge/TypeScript-5-blue.svg)

Give any AI agent access to your Obsidian vault over MCP. Run it locally against your vault files, or pair it with [Self-hosted LiveSync](https://github.com/vrtmrz/obsidian-livesync) and deploy to the cloud so it works even when your machine is off.

> **Example:** From your phone, ask your AI: "What's in my daily note for today?" — and get the full content back, with a link to open it in Obsidian.

---

## How it works

The server connects to your vault in two ways:

- **Filesystem mode** — reads `.md` files directly from your vault folder. No database needed.
- **CouchDB mode** — reads from a CouchDB database, locally or in the cloud. Your vault syncs to CouchDB via [Self-hosted LiveSync](https://github.com/vrtmrz/obsidian-livesync), the community Obsidian plugin (600k+ downloads). The MCP server reads from CouchDB directly using [livesync-commonlib](https://github.com/vrtmrz/livesync-commonlib) — the same library that powers the plugin — for proper chunk handling and E2E encryption support.

Both modes expose the same MCP tools over HTTP, so any MCP-compatible agent can connect: Claude, Copilot, custom agents, anything that speaks the [Model Context Protocol](https://modelcontextprotocol.io).

---

## Web UI

When `MCP_AUTH_TOKEN` is set, the server also serves a browser view of the vault at `BASE_URL/web/`: a folder tree, recent notes, tag list, filename and full-text search, and rendered notes with wikilinks, backlinks, callouts, highlights and properties. Notes can be created, edited (Ctrl/Cmd+S saves), renamed and deleted, and task checkboxes toggle in place. Writes go through the same backend as the MCP tools, so they sync to every device via LiveSync, and `READ_ONLY` / `READ_FOLDERS` / `WRITE_FOLDERS` apply. A save is refused with a conflict prompt if the note changed elsewhere since it was opened.

**Cloudflare Access (recommended when exposed through a Cloudflare tunnel):** put an Access application in front of the UI's hostname and set `CF_ACCESS_TEAM_DOMAIN` (e.g. `myteam.cloudflareaccess.com`) and `CF_ACCESS_AUD` (the application's AUD tag). The server then verifies the Access JWT on every request (signature, audience, issuer, expiry) and the password login is off. `CF_ACCESS_EMAILS` optionally restricts it further to a comma-separated list of emails. Set `WEB_HOSTNAME` to serve the UI on its own hostname: there `/` redirects to `/web/` and the MCP and OAuth endpoints are not served.

**Password:** without Cloudflare Access, sign in with `MCP_AUTH_TOKEN` (or `WEB_PASSWORD` if set). The session is an HttpOnly, SameSite=Strict cookie valid for `WEB_SESSION_DAYS` (default 30); changing the password signs every browser out. Set `WEB_UI=false` to turn the UI off. Attachments (images, PDFs) are not shown in the web UI.

---

## Choose your setup

| Need it always available? | Have LiveSync? | Go to |
|---|---|---|
| Yes | Yes | [Setup A](#a-deploy-mcp-to-the-cloud) — add MCP alongside your existing CouchDB |
| Yes | No | [Setup B](#b-deploy-everything-to-the-cloud) — CouchDB + MCP + LiveSync from scratch |
| No | — | [Setup C](#c-run-on-your-machine) — filesystem or CouchDB, npx or Docker |

---

## A. Deploy MCP to the cloud

You already have LiveSync and CouchDB on an always-on server. You just need the MCP server deployed alongside it.

**Using Fly.io setup script** (macOS/Linux, or WSL on Windows):

```bash
git clone https://github.com/es617/obsidian-sync-mcp.git
cd obsidian-sync-mcp
./deploy/setup.sh    # choose option 2 (MCP only)
```

The script asks for your CouchDB connection details, vault name, and encryption passphrase.

**Or run the Docker image on any always-on server:**

```bash
docker run -p 8787:8787 \
  -v mcp-data:/data -e DATA_DIR=/data \
  -e COUCHDB_URL=https://your-couchdb:5984 \
  -e COUCHDB_USER=admin -e COUCHDB_PASSWORD=yourpassword \
  -e COUCHDB_DATABASE=obsidian -e VAULT_NAME=MyVault \
  -e COUCHDB_PASSPHRASE=your-encryption-passphrase \
  -e COUCHDB_OBFUSCATE_PROPERTIES=false \
  -e MCP_AUTH_TOKEN=yourpassword \
  -e BASE_URL=https://your-server-url \
  ghcr.io/es617/obsidian-sync-mcp:latest
```

Set `COUCHDB_PASSPHRASE` if you use E2E encryption in LiveSync. Set `COUCHDB_OBFUSCATE_PROPERTIES=true` if "Obfuscate Properties" is also enabled in your LiveSync settings. For an existing vault the server detects the actual setting from the database at startup and corrects a mismatch with a warning; only for a brand-new empty database does the value need to match your LiveSync settings. If the vault was created with LiveSync 1.0.33+ and path obfuscation, also set `COUCHDB_ID_DERIVATION_KEY` to your LiveSync recovery code (`sls-id-v1:...`, from "Show current recovery code") so the server can resolve note paths. Unicode NFC path identity (the default for databases created with LiveSync 1.0.49+) is detected from the database automatically; a brand-new empty database gets NFC unless you set `COUCHDB_PATH_NORMALIZATION=legacy`. Set `BASE_URL` to your public URL (required for OAuth callbacks when agents connect over HTTPS).

Your MCP endpoint is `https://your-app.fly.dev/mcp` (Fly.io) or `https://your-server:8787/mcp` (Docker behind HTTPS).

See [Cost](#cost-flyio) for Fly.io pricing.

Requires [flyctl](https://fly.io/docs/flyctl/install/) for the Fly.io path:

```bash
curl -L https://fly.io/install.sh | sh
export PATH="$HOME/.fly/bin:$PATH"  # add to ~/.zshrc or ~/.bashrc
fly auth login
```

---

## B. Deploy everything to the cloud

Starting fresh — no LiveSync yet. Deploy CouchDB and MCP together, then set up LiveSync in Obsidian.

**Using Fly.io setup script** (macOS/Linux, or WSL on Windows):

```bash
git clone https://github.com/es617/obsidian-sync-mcp.git
cd obsidian-sync-mcp
./deploy/setup.sh    # choose option 1 (CouchDB + MCP)
```

The script generates credentials, creates the database, and deploys. Save the credentials it prints.

**Or with Docker Compose on any always-on server:**

```bash
git clone https://github.com/es617/obsidian-sync-mcp.git
cd obsidian-sync-mcp

cat > .env <<EOF
COUCHDB_PASSWORD=changeme
MCP_AUTH_TOKEN=changeme-too
VAULT_NAME=MyVault
EOF

docker compose up -d
```

**After deployment:**

1. In Obsidian, install [Self-hosted LiveSync](https://github.com/vrtmrz/obsidian-livesync) and configure it with the credentials from the setup output
2. Your MCP endpoint is `https://your-app.fly.dev/mcp` (Fly.io). With Docker Compose the MCP port is published on `localhost:8787` only; to reach it from other machines, put an HTTPS tunnel or reverse proxy in front (see [remote access](#c-run-on-your-machine)) and set `BASE_URL` to its public URL
3. The `MCP_AUTH_TOKEN` is the password you enter when an agent connects

```
Always-on server
├── CouchDB + persistent storage
└── MCP server
      ↑                    ↑
Obsidian + LiveSync    AI agents
```

Requires [flyctl](https://fly.io/docs/flyctl/install/) for the Fly.io path:

```bash
curl -L https://fly.io/install.sh | sh
export PATH="$HOME/.fly/bin:$PATH"  # add to ~/.zshrc or ~/.bashrc
fly auth login
```

---

### Cost (Fly.io)

Applies to both Setup A and Setup B.

| Component | Cost |
|---|---|
| CouchDB + MCP VM (shared, 512MB) | ~$3-4/month (kept alive by LiveSync) |
| MCP-only VM (shared, 256MB) | ~$0-2/month (suspends when idle) |
| 1GB persistent volume | ~$0.15/month |

As of March 2026, Fly.io [may waive charges under $5/month](https://community.fly.io/t/bill-clarification-under-5-usd-of-usage-bill-charges-are-waived/26366), which could make this effectively free with a shared IPv4. Either way, cheaper than Obsidian Sync ($4/month) and you own the data.

---

## C. Run on your machine

Run the MCP server locally. Works with filesystem mode (reads vault files directly) or CouchDB mode (if you have LiveSync). Machine must stay on for agents to reach it.

**Filesystem mode (simplest):**

```bash
VAULT_PATH=~/Documents/MyVault \
VAULT_NAME=MyVault \
npx obsidian-sync-mcp
```

**CouchDB mode (if you have LiveSync):**

```bash
COUCHDB_URL=http://localhost:5984 \
COUCHDB_USER=admin \
COUCHDB_PASSWORD=yourpassword \
COUCHDB_DATABASE=obsidian \
COUCHDB_PASSPHRASE=your-encryption-passphrase \
COUCHDB_OBFUSCATE_PROPERTIES=false \
VAULT_NAME=MyVault \
npx obsidian-sync-mcp
```

Omit `COUCHDB_PASSPHRASE` if you don't use E2E encryption in LiveSync. Set `COUCHDB_OBFUSCATE_PROPERTIES=true` if "Obfuscate Properties" is also enabled in your LiveSync settings. For an existing vault the server detects the actual setting from the database at startup and corrects a mismatch with a warning; only for a brand-new empty database does the value need to match your LiveSync settings. If the vault was created with LiveSync 1.0.33+ and path obfuscation, also set `COUCHDB_ID_DERIVATION_KEY` to your LiveSync recovery code (`sls-id-v1:...`) so the server can resolve note paths. Unicode NFC path identity (the default for databases created with LiveSync 1.0.49+) is detected from the database automatically; a brand-new empty database gets NFC unless you set `COUCHDB_PATH_NORMALIZATION=legacy`.

**Or with Docker:**

```bash
docker run -p 127.0.0.1:8787:8787 \
  -v mcp-data:/data -e DATA_DIR=/data \
  -e VAULT_PATH=/vault -v ~/Documents/MyVault:/vault \
  -e VAULT_NAME=MyVault \
  ghcr.io/es617/obsidian-sync-mcp:latest
```

Your MCP endpoint is `http://localhost:8787/mcp`.

**Want remote access?** Add a tunnel (machine must stay on):

```bash
cloudflared tunnel --url http://localhost:8787    # free
tailscale funnel 8787                             # or Tailscale
ngrok http 8787                                   # or ngrok
```

Set `BASE_URL` to the tunnel URL when using authentication.

---

## Tools

| Tool | Description |
|---|---|
| `read_note` | Read a note's markdown content by path (CouchDB mode: with its revision) |
| `write_note` | Create or overwrite a note (replaces entire content); optional `expected_revision` |
| `edit_note` | Edit a note without rewriting it — append, prepend (after frontmatter), or replace exact text; optional `expected_revision` |
| `list_folders` | List all folders in the vault with note counts — use to discover folder names |
| `list_tags` | List all tags in the vault with counts — use to discover tags before filtering |
| `list_notes` | List notes with timestamps. Filter by folder, name, tag, or date. Sort by name or modified. |
| `search_notes` | Search note text for terms (OR, case-insensitive substrings); paths and frontmatter titles are searched first. Filter by folder, tag, or date. Returns paths with one context line each, never the note body, after a status line that states which CouchDB sequence the index is caught up with. |
| `delete_note` | Delete a note |
| `move_note` | Move or rename a note — works across folders, creates destination folders automatically |
| `get_note_metadata` | Get frontmatter, tags, outgoing links, backlinks, size, timestamps and (CouchDB mode) revision — navigate the knowledge graph |

### Concurrent edits (CouchDB mode)

Several agents, or several server instances on one database, can edit the same note at once without losing each other's changes:

- `read_note` and `get_note_metadata` show the note's revision (`Revision: 12-3f9c…`, CouchDB's `_rev`).
- `edit_note` applies its change to the text it read and writes only if the note is still at that revision. If another writer got there first, it reads the note again and re-applies the change: at least 10 rounds, then until 50 rounds or 3 seconds, whichever comes first (on a fast database the 50-round cap usually ends it in 1-2 seconds; time spent waiting behind this instance's other edits of the note is not counted); a `replace` checks `old_text` again each time, so two agents replacing the same text get one success and one `old_text not found`. If the note keeps changing all that time (several writers hammering one note through different instances), nothing is written and the answer says so: such an edit is refused, never silently lost.
- `write_note` replacing an existing note also writes only on the revision it just read, and if another writer got in between it retries on the same budget as `edit_note` (always safe: the new text doesn't depend on the old one). The last write still wins, as before, but it no longer leaves a hidden conflict revision next to a concurrent edit; if the note keeps changing for the whole budget, nothing is written and the answer says so. Creating a file (a new note, `write_attachment` or `create_attachment_upload` without `overwrite`, or a move onto a new path) is one create-only write at CouchDB: if anyone else (Obsidian, another instance) saved a file there after the check, a create is refused and their file is kept, and an upsert replaces it as an ordinary overwrite. (A file Obsidian has created but not yet replicated to CouchDB can't be seen; when it arrives, LiveSync shows the two versions as a conflict rather than losing one.)
- `write_note` and `edit_note` accept an optional `expected_revision`: the write only happens if the note is still at that revision; otherwise nothing is written and the answer names the current revision. `edit_note` with `expected_revision` does not retry.
- `edit_note` calls that wait on the same note through one instance are written together: applied in arrival order to one read of the note and stored in one write (at most 64 per write). Each one's answer carries that write's revision, so several edits can report the same `Revision:`, and the group shares one retry budget: if the note keeps changing for the whole budget, every edit in the group is refused. An edit that can't apply (`old_text not found`) is answered on its own and the others still land; if CouchDB certainly stored nothing of the group's write (a body over `max_http_request_size`, say), the edits are written one at a time so only the one that fails by itself is refused. Any other failure (a 5xx, a timeout, a lost response) is answered to every edit in the group, as it would be to a single edit: that write may still land, and writing the edits again could apply them twice. Edits with `expected_revision` are never grouped, and edits through different spellings of one path on a case-insensitive vault are grouped per spelling.
- A `delete_note`, `move_note`, `write_note`, or an `edit_note` with `expected_revision`, that arrives while `edit_note` calls on the same note are still queued can run before them: queued edits don't hold a place in line. Both orders are valid for calls that overlap, and every answer is truthful (the edits then answer `Note not found`, or apply to the new text).

Local mode has no revisions: reads show none, and `expected_revision` is refused rather than ignored. Instead, `edit_note`, `write_note`, `delete_note` and `move_note` calls on one note take turns on the server (two spellings of one file on a case-insensitive file system, or a symlink and its target, count as one note), so concurrent edits each land; programs other than the server, Obsidian included, don't take turns with them. Notes and attachments are written to a hidden temporary file in the same folder and renamed into place, so nothing ever reads half a file. The file keeps its permissions (and on macOS its creation time; elsewhere it gets a new one), and another hard link to it keeps the old content. `delete_note` and `move_note` do not check revisions yet (except a case-only rename on a case-insensitive vault, which rewrites the one note like `write_note`). Edits made in Obsidian reach CouchDB through LiveSync replication, which has no revision check; an Obsidian edit racing an agent edit is still left to LiveSync's conflict handling.

### Plugins (opt-in)

Plugins add your own tools without forking. They are off by default: nothing loads unless `PLUGINS` is set.

- `PLUGINS=tasks,daily-note` loads only those plugins. A name with no plugin file stops startup. List names without the extension (`tasks`, not `tasks.mjs`).
- `PLUGINS=all` loads every plugin in the directory, including any added later. That's risky: whoever can put a file there can run code in the server. Prefer a list of names.

A plugin is a `.mjs` file (`.js` also works, see below) in `plugins/` in `DATA_DIR`, or in `PLUGIN_DIR` when set, named by its file name without the extension; files starting with a dot are skipped. A symlink to a file counts, so a read-only Kubernetes ConfigMap can be mounted as the whole directory. Startup refuses a plugin directory inside `VAULT_PATH`, and a plugin whose symlink resolves into it: plugins never live where synced devices or agents can write. The check compares resolved paths, so it can't see a bind mount or a hard link of a vault folder, or a plugin that imports from a subfolder that is a symlink into the vault: never mount anything from inside the vault as `PLUGIN_DIR`. With `DATA_DIR`, `HOME` and `USERPROFILE` unset or empty the data directory falls back to `/tmp`, so plugins then need `PLUGIN_DIR`. Each plugin default-exports a function that receives a context:

```js
// plugins/tasks.mjs, loaded with PLUGINS=tasks
export default function register(ctx) {
    ctx.addTool({
        name: "add_task",
        description: "Append a task to a note.",
        parameters: ctx.z.object({ path: ctx.z.string(), task: ctx.z.string() }),
        execute: async ({ path, task }) => {
            await ctx.vault.editNote(path, (text) => `${text}\n- [ ] ${task}`);
            return `Added to ${path}`;
        },
    });
}
```

The context has `addTool` (same shape as a built-in tool), `z` (the server's zod, for parameters), `vault`, `vaultName`, `readOnly` and `log`; it is frozen, and each plugin gets its own. `ctx.vault` offers `readNote`, `getMetadata`, `listNotes`, `writeNote` (with `createOnly`), `editNote`, `deleteNote` and `moveNote`. Its writes go through the built-in tools' own write path, so they pass the same checks (`READ_ONLY`, `READ_FOLDERS`, `WRITE_FOLDERS` with its create/update/delete permissions), give the same answers and keep the search index current; a refused write is returned to the agent as the tool's answer. Paths and content must be strings, and an `editNote` callback must return the new text as a string, or the write is refused. In CouchDB mode the callback runs again when another writer changed the note in between, so it must have no side effects: compute the new text from the text it is given, and nothing else. Edits of one note queued on the server are written together, plugin and `edit_note` alike, so the text the callback gets, and the text `editNote` returns, can already hold other callers' edits. `listNotes` with a backslash in the folder is refused with `list_notes`'s answer.

`addTool` works only while the plugin's function runs (or until its promise resolves); a later call throws. Tool names of built-in tools are reserved even when the tool is switched off (`READ_ONLY`, attachments off), and a name that is already taken stops startup, as does a selected plugin that doesn't load or throws, or whose loading or setup hasn't finished after 30 seconds. Files not selected by `PLUGINS` are never read. Each plugin is logged with its file and the file it resolves to, which is the code that runs, before it is imported and once it is loaded. The 30 seconds can't interrupt a plugin stuck in a synchronous loop; a `Plugin loading` line with no `Plugin loaded` after it names that plugin:

```
Plugin loading: tasks (tasks.mjs -> /plugins/..2026_11_28_10_00_00.000000001/tasks.mjs)
Plugin loaded: tasks (tasks.mjs -> /plugins/..2026_11_28_10_00_00.000000001/tasks.mjs)
```

Under `READ_ONLY=true` plugin tools stay listed and every write they try is refused with the `READ_ONLY` message. A plugin that only makes sense with writes can skip registering its write tools when `ctx.readOnly` is true.

Writing plugins:

- A tool is a plain object literal with only `name`, `description`, `parameters`, `outputSchema`, `annotations`, `_meta`, `timeoutMs` and `execute`; any other field (`canAccess`, say) stops startup, and so does a `_meta` or `annotations` that JSON can't carry. Its `parameters` is a schema such as `ctx.z.object({...})`. MCP clients refuse the whole tool list when one tool's schema isn't an object, so `addTool` converts `parameters`, and `outputSchema` when given, to JSON Schema the way `tools/list` does and stops startup unless it is `type: "object"`: a top-level `ctx.z.string()`, `ctx.z.array(...)`, union or `ctx.z.any()` is refused, and so are types JSON Schema can't carry (`ctx.z.date()`, `ctx.z.bigint()`; take a string and parse it), schemas not built with `ctx.z`, and a `description`, `annotations` or `_meta` of the wrong type. A plain object of fields (`{ path: ctx.z.string() }`) stops startup, and so does a class instance: `addTool` copies only the object's own fields, so a method such as `execute` is lost and the tool fails with "needs parameters (a schema such as ctx.z.object({...})) and execute".
- Prefer `.mjs`. A `.js` file with `export default` loads only on Node 22.7 or later (which detects the module syntax; 22.0 to 22.6 fail with "Unexpected token 'export'"), or when a `package.json` with `"type": "module"` sits in or above the plugin directory.
- A plugin can't `import` the server's packages by name (`zod`, `fastmcp` and so on): Node looks for them next to the plugin file, not in the server's `node_modules`. Use what `ctx` gives you (`ctx.z` for parameters). Node's built-in modules (`node:fs` and so on) work.

With Docker, mount your plugins read-only and point `PLUGIN_DIR` at them:

```bash
docker run ... \
  -v ./plugins:/plugins:ro -e PLUGIN_DIR=/plugins -e PLUGINS=tasks \
  ghcr.io/es617/obsidian-sync-mcp:latest
```

On Fly.io, build your own image from the published one with the plugins copied in (`COPY plugins/ /plugins/`) and set `PLUGIN_DIR=/plugins` and `PLUGINS`. With the default directory, `deploy/mcp-with-db` would look in `/opt/couchdb/data/.mcp/plugins` on the CouchDB volume.

**A plugin runs inside the server process with the server's rights.** The context gives no way around the checks above, but a plugin's own code can import Node's modules, read the server's environment (CouchDB credentials included) and reach the network. Enable only code you trust as much as the server itself, and keep the plugin directory writable only by whoever deploys the server.

Plugins load once, at startup: changing one means a restart. Agents can't write or reload plugins; that may come later as a separate opt-in.

### Attachments (opt-in)

With `ATTACHMENTS_ENABLED=true`, agents can also store images, PDFs, audio and video in the vault. In CouchDB mode they are written through livesync-commonlib, chunked and encrypted the same way as a file added in Obsidian, so they sync to every device.

| Tool | Description |
|---|---|
| `create_attachment_upload` | Get a one-time upload URL for a vault path. The agent sends the raw bytes there with HTTP `PUT`, e.g. `curl -fsS -X PUT --data-binary @shot.png '<url>'`. Use this for anything but tiny files. With `embed_in_note`, the file is embedded in that note once the upload succeeds |
| `write_attachment` | Fallback for clients that cannot make HTTP requests: save a tiny file from base64 (default limit 32 KB). Every byte is a model output token, so a 32 KB file is already ~13k tokens and minutes of generation. Takes `embed_in_note` too |
| `move_attachment` | Move or rename an attachment (embeds in notes are not rewritten; the response lists notes that still point at the old path) |
| `delete_attachment` | Delete an attachment |
| `get_attachment_metadata` | Size, timestamps, and the notes that embed or link it |
| `list_attachments` | List attachments with size, date and how many notes use each. Filter by folder, name or extension, sort by name, date or size, or pass `unreferenced=true` to find files no note embeds or links |

To save a file and append its embed to an existing note in one call, pass `embed_in_note` to `create_attachment_upload` or `write_attachment`:

| Parameter | Description |
|---|---|
| `embed_in_note` | Vault-relative path of an existing note to append `![[path]]` to (with a blank line before it). Validated before anything is stored (valid note path, `WRITE_FOLDERS` `update` permission, `READ_FOLDERS` visibility, note exists, and attachment path has no `#`, `^`, `|`, `[` or `]` that break wikilink embeds) |
| `caption` | Optional italic line under the embed, so it shows in Obsidian and is found by `search_notes` |

If the note already embeds the file (for example when using `overwrite=true`), it is left unchanged so no duplicate embed is added. For an upload, the embed is added after the `PUT` succeeds through the same edit path as `edit_note` (including CouchDB revision checks and retries); the `201` response then has `embedded_in`, or `embed_error` if the note changed or vanished in the meantime (the file is stored either way). Without `embed_in_note`, embed the file yourself with `edit_note`, e.g. `![[Attachments/shot.png]]`.

Upload URLs are served by this server at `BASE_URL/attachments/upload/<token>`, so `BASE_URL` must be reachable by the agent. The token in the URL is the only credential for that request: 32 random bytes, valid for one upload, one path, and `ATTACHMENT_UPLOAD_TTL_SECONDS`. Path checks, `WRITE_FOLDERS` and the size limit are applied when the URL is created, and existing files are never replaced unless the agent passed `overwrite=true` (which also needs the `update` permission under `WRITE_FOLDERS`). That last rule is checked again when the file is written, in the same step as the write, so of two concurrent uploads to one new path only the first succeeds and the other gets `409`.

**Behind a reverse proxy that allowlists paths:** match the exact upload URL, `PUT` with path `^/attachments/upload/[A-Za-z0-9_-]{43}$`, not the `/attachments/upload/` prefix. The server resolves `..` and `%2e%2e` in the path after the proxy has matched it, so with a prefix rule `/attachments/upload/../../mcp` reaches `/mcp`.

Allowed extensions: `avif`, `bmp`, `gif`, `jpeg`, `jpg`, `png`, `webp`, `flac`, `m4a`, `mp3`, `ogg`, `wav`, `3gp`, `mkv`, `mov`, `mp4`, `ogv`, `webm`, `pdf`. Text formats (`.md`, `.svg`, `.html`, `.js`, `.json`, `.canvas`, ...) and dot-folders such as `.obsidian/` are always refused. Attachments never appear in `list_notes` or `search_notes`. For `list_attachments` the server keeps their path, size and modification time in its metadata index, learned from the CouchDB change feed (from the metadata alone, so file contents are never downloaded) or, in filesystem mode, from a scan at startup and the file watcher. References are matched by file name, the way Obsidian resolves `![[shot.png]]`, from `[[wikilinks]]`, `![[embeds]]` and markdown links such as `![](Attachments/shot.png)`. Two files with the same name in different folders therefore count as referenced if either one is, which errs on the safe side when cleaning up.

Every tool response includes a link that opens the note in Obsidian. Claude's apps (web, desktop and iOS) don't make `obsidian://` links clickable, so when `BASE_URL` is a public `https://` URL the links go through a small page on this server, `BASE_URL/open#vault=...&file=...`, which forwards the browser to the [Obsidian URI](https://help.obsidian.md/Extending+Obsidian/Obsidian+URI) `obsidian://open?vault=...&file=...` (with a button in case the jump is blocked). The note's name stays in the part after `#`, which the browser never sends to the server. Otherwise tools return the `obsidian://` link itself. `NOTE_LINKS` picks one or the other. Behind a reverse proxy that allowlists paths, allow `GET /open`.

> "Add a bullet point to my daily note." "Find my notes about the MCP server and fix the typo in the second one."

---

## Authentication

Set `MCP_AUTH_TOKEN` to a password to enable authentication. If the server is reachable from the internet, make it long and random (`openssl rand -base64 32`); you type it once per client, and failed attempts are rate limited, not prevented:

```bash
MCP_AUTH_TOKEN=mysecretpassword npx obsidian-sync-mcp
```

The server includes a self-contained OAuth 2.1 provider. When an agent connects:

1. A browser window opens with a password page
2. Enter the `MCP_AUTH_TOKEN` password
3. The agent gets an access token and refreshes it transparently

The session is shared across all your Claude interfaces (Desktop, Web, Mobile) and persists across server restarts. You'll need to re-enter the password after 14 days of inactivity (configurable via `MCP_REFRESH_DAYS`).

For non-OAuth clients (curl, MCP Inspector, custom agents), you can also pass the token directly as `Authorization: Bearer <MCP_AUTH_TOKEN>`. Wrong tokens there are logged and locked out like wrong passwords on the login page (see [SECURITY.md](SECURITY.md)).

Without `MCP_AUTH_TOKEN`, the server runs without authentication — suitable for local use or behind a private network.

---

## Environment variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `VAULT_PATH` | Filesystem mode | — | Path to your Obsidian vault directory |
| `COUCHDB_URL` | CouchDB mode | — | CouchDB server URL |
| `COUCHDB_USER` | CouchDB mode | `admin` | CouchDB username |
| `COUCHDB_PASSWORD` | CouchDB mode | — | CouchDB password (required) |
| `COUCHDB_DATABASE` | CouchDB mode | `obsidian` | CouchDB database name. The server never creates it: if it doesn't exist, startup fails with an error |
| `COUCHDB_PASSPHRASE` | CouchDB mode | — | LiveSync E2E encryption passphrase (must match plugin setting) |
| `COUCHDB_OBFUSCATE_PROPERTIES` | CouchDB mode | `false` | Set to `true` if "Obfuscate Properties" is enabled in LiveSync (obfuscates file paths, sizes, dates in the database). For existing vaults the actual setting is auto-detected at startup; this value only decides the format for a brand-new empty database |
| `COUCHDB_ID_DERIVATION_KEY` | CouchDB mode | — | LiveSync "independent ID derivation" recovery code (`sls-id-v1:...`). Needed to read and write notes on vaults created with LiveSync 1.0.33+ that use path obfuscation; leave unset for older (passphrase-derived) vaults. Get it from LiveSync's "Show current recovery code" |
| `COUCHDB_CASE_SENSITIVE` | CouchDB mode | `false` | Set to `true` only if your LiveSync vault has "Handle filenames as case-sensitive" enabled. It must match the vault, or obfuscated document IDs won't resolve (the server fails to start with a clear message). Leave unset otherwise |
| `COUCHDB_PATH_NORMALIZATION` | CouchDB mode | `auto` | LiveSync path identity: how file names map to document IDs. `auto` follows the database, and uses `nfc` (Unicode NFC, so `Café.md` typed on macOS or Linux is the same note) for a brand-new empty database, matching LiveSync 1.0.49+. The server declares the choice in an empty database at startup, so set `legacy` before first starting it only if your LiveSync devices use legacy identity (vaults set up before 1.0.49). An explicit value that contradicts an existing database fails startup, since changing it needs a rebuild from LiveSync |
| `VAULT_NAME` | Both | `MyVault` | Vault name (used for deep links and index storage) |
| `MCP_AUTH_TOKEN` | Optional | — | Password for authentication |
| `BASE_URL` | Optional | `http://localhost:PORT` | Public URL (for OAuth callbacks when using a tunnel) |
| `NOTE_LINKS` | Optional | `auto` | How tool results link to notes. `https`: through `BASE_URL/open`, which opens the note in Obsidian; this works in Claude's apps, and needs `BASE_URL` (plain `http://` is accepted too, e.g. on a private network). `obsidian`: `obsidian://open?...` links, which Claude's apps show as plain text. `auto` is `https` when `BASE_URL` is an `https://` URL that isn't localhost or a loopback address, `obsidian` otherwise. Any other value stops the server at startup |
| `PORT` | Optional | `8787` | HTTP port |
| `HOST` | Optional | `0.0.0.0` | Bind address (`127.0.0.1` to restrict to localhost) |
| `MCP_ALLOWED_HOSTS` | Optional | — | Comma-separated extra `Host` values accepted in no-auth mode (e.g. `192.168.1.5,mybox.local`). No-auth mode rejects any other Host to block browser DNS-rebinding; localhost is always allowed. Ignored when `MCP_AUTH_TOKEN` is set. |
| `DATA_DIR` | Optional | `~/.obsidian-mcp` | Directory for persisted data (metadata index, auth tokens) |
| `LOG_LEVEL` | Optional | — | Set to `debug` for verbose logging (library logs, change feed, index sync) |
| `DISPLAY_TIMEZONE` | Optional | server's zone | IANA time zone for the human-readable half of the server time in `search_notes` status lines (UTC is always printed beside it), e.g. `Europe/Berlin`. An invalid zone falls back to UTC with a warning at startup |
| `MCP_REFRESH_DAYS` | Optional | `14` | Days before auth session expires |
| `MCP_SESSION_IDLE_TIMEOUT_SECONDS` | Optional | `0` (off) | Close an MCP session that has sent no authenticated `POST` for this many seconds; a later request on it gets `404 Session not found` and the client must initialize again, which not every client does. `0` keeps sessions until the client sends `DELETE`. If you set it, keep it above your longest tool call. See [MCP sessions](#mcp-sessions) |
| `MCP_SSE_KEEPALIVE_SECONDS` | Optional | `15` | Write a `: keepalive` comment on open event streams this often, so clients with an idle-read timeout don't drop a quiet `GET /mcp` stream. `0` turns it off. |
| `READ_ONLY` | Optional | `false` | Set to `true` to disable all write tools (`write_note`, `edit_note`, `delete_note`, `move_note`). Only read tools are exposed via MCP (plugin tools stay listed, but their writes are refused), and the vault backend rejects writes as well. Useful when sharing the server with multiple AI clients and write access should be opt-in. This protects the vault from MCP clients; it is not a database-level guarantee. To make CouchDB itself refuse writes, use CouchDB-side controls, such as a `validate_doc_update` function that rejects the server's CouchDB user. |
| `PLUGINS` | Optional | — | Plugins to load: a comma-separated list of names, or `all` (risky: anything put in the directory runs). Unset or empty: none. See [Plugins](#plugins-opt-in). |
| `PLUGIN_DIR` | Optional | `DATA_DIR/plugins` | Directory the plugins are loaded from; must be outside `VAULT_PATH`. Required for plugins when `DATA_DIR`, `HOME` and `USERPROFILE` are all unset or empty. In Docker, mount the plugins read-only and set this (see [Plugins](#plugins-opt-in)). |
| `READ_FOLDERS` | Optional | — | Comma-separated list of vault-relative folders agents may see (e.g. `Homelab,Projects`). Everything else is hidden: it answers like a file that doesn't exist, is left out of listings, search, tags, backlinks and counts, and can't be written. Add `:none` to hide a folder inside a visible one: `Homelab,Homelab/Keys:none`, or `/,Private:none` for everything but `Private` (`/` stands for the vault root). Prefer listing what agents may see: a new folder is then hidden until you add it. Folders are matched as in `WRITE_FOLDERS` (most specific folder wins, folder boundaries, a case variant gets only what both spellings allow), so spell them exactly as in the vault. The server refuses to start on an unknown permission, a folder listed twice, a list that hides everything, or a `WRITE_FOLDERS` entry with nothing readable in it. In local mode, files and folders reached through a symlink are hidden while it is set (the server warns if a listed folder is one). Unset or empty means the whole vault is readable. See [Limiting what agents see](#limiting-what-agents-see). |
| `WRITE_FOLDERS` | Optional | — | Comma-separated list of vault-relative folders where agents may write (e.g. `MCP,Inbox`). Paths outside the listed folders are read-only (to hide them, see `READ_FOLDERS`). Add permissions after a colon to limit a folder: `create` (add new files), `update` (change existing files) and `delete` (delete files or move them away), joined with `+`. A folder without permissions gets all three, and `none` makes it read-only (`/,Archive:none`). For example `MCP,Raw:create,Notes:create+update`: anything goes in `MCP`, agents can add to `Raw` but never overwrite, edit, move or delete what is there, and can add and edit in `Notes` but not delete. `move_note` and `move_attachment` need `delete` at the source and `create` at the destination, and never replace an existing note. An attachment is replaced only with `overwrite=true`, which needs both `create` and `update`, so attachments can't be replaced in an `update`-only folder. The most specific folder applies, so `Raw:create,Raw/scratch` makes `Raw/scratch` fully writable; `/` stands for the vault root (`/,Raw:create` makes everything writable except `Raw`). Matching is folder-boundary-aware (`MCP` matches `MCP/note.md` but not `MCP-private/note.md`). Paths are compared the way the vault resolves them: a case variant of a folder (`raw/`) gets only what both spellings allow, since LiveSync, macOS and Windows treat them as one folder. Note and attachment paths with a backslash are refused, so separate folders with `/`. The server refuses to start on an unknown permission, a folder listed twice (case variants included) or a folder that can never match. Enforced server-side, unlike `MCP_INSTRUCTIONS`; in local mode, writes, deletes and moves through a symlink (to a file or a folder) are refused while it is set, since the check sees the requested path; reads still follow symlinks unless `READ_FOLDERS` is set. Ignored when `READ_ONLY=true`; unset or empty means the whole vault is writable. |
| `ATTACHMENTS_ENABLED` | Optional | `false` | Set to `true` to enable the [attachment tools](#attachments-opt-in) and the upload endpoint. Under `READ_ONLY=true` only `get_attachment_metadata` and `list_attachments` are exposed and the endpoint is not mounted. With CouchDB, startup then always reads the change feed from the beginning to learn existing attachments (it already does so whenever notes are indexed, to rebuild the search text) |
| `ATTACHMENT_MAX_BYTES` | Optional | `20971520` (20 MB) | Largest file accepted by an upload URL. The whole file is held in memory while it is written |
| `ATTACHMENT_INLINE_MAX_BYTES` | Optional | `32768` (32 KB) | Largest decoded file accepted by `write_attachment`. Base64 costs about one output token per 2.5 bytes, so raising this mainly makes slow, error-prone calls possible |
| `ATTACHMENT_UPLOAD_TTL_SECONDS` | Optional | `600` | How long an upload URL stays valid |
| `ATTACHMENT_EXTENSIONS` | Optional | all supported | Comma-separated subset of the supported extensions to allow, e.g. `png,jpg,pdf`. Can only narrow the list; an unsupported extension is a startup error |
| `MCP_INSTRUCTIONS` | Optional | — | Extra text appended to the server's MCP `instructions` (the string clients inject into the system prompt). Use this to bake vault-specific conventions into the server — e.g. folder structure, naming rules, folders to avoid — so they apply across every MCP client without per-client config. Best-effort: not all clients respect `instructions`. |
| `MCP_INSTRUCTIONS_FILE` | Optional | — | Path to a file (e.g. markdown) whose contents are appended to the MCP `instructions`. Easier than `MCP_INSTRUCTIONS` for multi-line conventions. If both are set, the file wins and `MCP_INSTRUCTIONS` is ignored (with a startup warning). Missing/unreadable file or files larger than 32 KB are fatal startup errors. **Store this file somewhere only the service user can write (e.g. `chmod 600`)** — its contents land in every MCP session's system prompt, so write access to it = prompt-injection access to every client. |

Set `VAULT_PATH` for filesystem mode or `COUCHDB_URL` for CouchDB mode.

### MCP sessions

A streamable-HTTP session (`/mcp`) normally ends only when its client sends `DELETE`. Clients that just exit, such as a script run by cron or an agent that crashed, would leave their session, and every response it was sent, in memory for the life of the process. Two bounds keep that in check:

- **Responses kept for stream resumption** (`Last-Event-ID`) share one store, capped at 1000 events or 8 MiB (UTF-8) across all sessions, oldest dropped first. A session can only resume its own streams. Event ids carry a random per-session key and a per-session counter, so one session's ids tell nothing about another's. A resumed standalone `GET` stream gets the messages its session missed; messages sent after that are stored for the next reconnect, not written to it.
- **Idle sessions can be closed** by setting `MCP_SESSION_IDLE_TIMEOUT_SECONDS`; it is off by default. With it off, a session that is never deleted stays open, without its responses (those live in the capped store), at about 27 KiB of heap each in our measurement. A server that sees many such clients, for example a script that runs every few minutes, should set it. A request on a closed session gets `404 Session not found`. The spec tells clients to initialize again, but not every client does: some fail every later call until the application rebuilds its transport, so check your clients before turning it on. Activity means an authenticated `POST` to the MCP endpoint. `GET` and `DELETE` are authenticated too but don't count, so an open `GET` stream alone does not keep a session open. A tool call still running when its session is closed is cut; nothing tracks requests in flight.

Also:

- A session whose `initialize` the server rejected (for example HTTP 406, when `Accept` lacks `text/event-stream`) has no id, so no client can delete it. It is closed after 60 seconds, or after the idle timeout if that is shorter, also when the timeout is off.
- Legacy `/sse` sessions are never closed for being idle: their `POST /messages` requests aren't counted as activity, so they would look idle while busy. They end when their `GET` stream closes.
- Two of these rely on internals of mcp-proxy and the MCP SDK. Each session's store is attached by replacing the SDK transport's private `_webStandardTransport._eventStore` when FastMCP emits `connect`. If a dependency update changes that shape, the server logs a warning once and that session stores and resumes nothing (no memory growth, and never another session's messages); the same check is what tells an `/mcp` session from an `/sse` one. Removing a rejected session relies on FastMCP's `sessions` getter returning its live list. `npm run test:session-lifecycle` catches a change in either.

---

## Try without an agent

Test the server interactively using the [MCP Inspector](https://github.com/modelcontextprotocol/inspector):

```bash
VAULT_PATH=~/Documents/MyVault npx obsidian-sync-mcp &
npx @modelcontextprotocol/inspector
```

Set transport to **Streamable HTTP**, enter `http://localhost:8787/mcp`, and connect.

---

## How to update

| How you run it | How to update |
|---|---|
| `npx obsidian-sync-mcp` | Automatic — npx pulls latest |
| Fly.io | From the same directory where you ran setup: `fly deploy`. If you lost the fly.toml, run `fly config save --app your-app-name` to restore it. |
| Docker | `docker pull ghcr.io/es617/obsidian-sync-mcp:latest` and restart. The image runs as the unprivileged `node` user (uid 1000). If your data volume was created by an older image that ran as root, make it writable once: `docker run --rm -v mcp-data:/data alpine chown -R 1000:1000 /data` (for a bind mount, `chown -R 1000:1000` the host directory) |

---

## Known limitations

- **Single vault per instance.** Each server connects to one vault. For multiple vaults, run multiple instances on different ports.
- **Single machine on Fly.io.** Auth state is in-memory, so multiple machines break the OAuth flow. The setup script enforces this automatically.
- **No conflict resolution.** If an agent and Obsidian edit the same note simultaneously, last write wins. In CouchDB mode, concurrent `edit_note` calls through this server (one instance or several) don't overwrite each other, and `write_note` replacing an existing note doesn't leave a hidden conflict revision; creating a note, `delete_note` and `move_note` are not revision-checked. See [Concurrent edits](#concurrent-edits-couchdb-mode).
- **Attachments are write-and-describe only.** With `ATTACHMENTS_ENABLED=true` agents can store, move and delete media files, but the server does not return attachment contents to the model.
- **Note links need a public https `BASE_URL` to be clickable in Claude's apps.** Without one, tools return `obsidian://` links, which Claude's web, desktop and iOS apps show as plain text. See `NOTE_LINKS`.
- **Node 22+ required.**
- **Setup script requires bash.** The `deploy/setup.sh` script works on macOS and Linux. On Windows, use WSL or Git Bash.

---

## Limiting what agents see

By default agents can read the whole vault. `READ_FOLDERS` limits them to some folders, and `WRITE_FOLDERS` limits where in those they can write:

```bash
READ_FOLDERS=Homelab,Projects,Homelab/Keys:none
WRITE_FOLDERS=Homelab
```

Agents read `Homelab` and `Projects` and write only in `Homelab`. `Homelab/Keys` and the rest of the vault don't exist for them.

A misspelled `:none` folder hides nothing, and the server can't tell it from one that doesn't exist yet. Listing the folders to show is safer: there a typo hides too much instead of too little.

What a client can still learn:

- The text of visible notes, including links that name a hidden note.
- That a folder is off limits, by trying to write there. The refusal is the same whether or not anything is in it.
- That an attachment embedded only by a hidden note exists, if the attachment itself is visible: `list_attachments` with `unreferenced=true` counts it as unreferenced, since it knows visible notes only. Don't let an agent delete by that list.
- That something in the vault changed (CouchDB mode): `search_notes` shows the database's sequence number, which hidden notes advance too.

`READ_FOLDERS` limits MCP clients, not the server: the process can still read and decrypt the whole vault. It also doesn't bind [plugin](#plugins-opt-in) code that goes around `ctx.vault`. All clients of one server see the same folders; for different ones, run one server each, with its own `MCP_AUTH_TOKEN` and `DATA_DIR`.

---

## Safety

This server gives an AI agent read/write access to your Obsidian vault.

**Agents can modify and delete notes.** Keep backups. Use tool approval deliberately. `READ_FOLDERS` and `WRITE_FOLDERS` limit what they reach.

**Authentication is optional.** Always set `MCP_AUTH_TOKEN` when exposing to the internet.

**Use HTTPS in production.** Use a tunnel or deploy behind a reverse proxy.

**Don't leave `LOG_LEVEL=debug` on in production.** Debug logging records every tool call's arguments, including note contents, and full error stacks. Credentials embedded in `COUCHDB_URL` are redacted from logs at every level.

This software is provided as-is under the [MIT license](https://github.com/es617/obsidian-sync-mcp/blob/main/LICENSE). You are responsible for what agents do with your vault.

---

## Development

```bash
git clone --recursive https://github.com/es617/obsidian-sync-mcp.git
cd obsidian-sync-mcp
npm install && npm run build
npm test              # unit tests
npm run test:e2e      # integration tests
npm run test:couchdb  # CouchDB harness (needs a throwaway CouchDB on localhost:5985)
npm run test:smoke    # full smoke test: built server over MCP against CouchDB, all vault configurations
npm run test:session-lifecycle  # session memory bounds against the built server (local mode, no CouchDB)
```

The CouchDB tests drop and recreate their own databases, so never point them at a real vault. Start a throwaway CouchDB with `docker run -d -p 5985:5984 -e COUCHDB_USER=admin -e COUCHDB_PASSWORD=test couchdb:3`. Set `TEST_PATH_NORMALIZATION=legacy` to run the harness on legacy path identity.

### Releasing

1. Commit the version bump to main: `package.json`, `package-lock.json`, `server.json`, and a `## <version>` section in `CHANGELOG.md`.
2. Either push a `v<version>` tag, or run the **Release** workflow (Actions → Release → Run workflow, which also works from a phone browser). The workflow checks the versions match, waits for CI on main's latest commit to pass, creates the tag and starts CI/CD on it, which publishes the GitHub release, the npm package and the Docker image.

---

## License

MIT — see [LICENSE](https://github.com/es617/obsidian-sync-mcp/blob/main/LICENSE).

## Acknowledgements

- [Self-hosted LiveSync](https://github.com/vrtmrz/obsidian-livesync) by vrtmrz — the Obsidian plugin and CouchDB sync protocol
- [livesync-commonlib](https://github.com/vrtmrz/livesync-commonlib) by vrtmrz — the shared library for reading/writing the LiveSync document format
- [FastMCP](https://github.com/punkpeye/fastmcp) — TypeScript MCP framework
- [CouchDB](https://couchdb.apache.org/) — document database
- [Fly.io](https://fly.io/) — deployment platform
