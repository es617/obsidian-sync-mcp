# Architecture

## Overview

```
Obsidian (phone/desktop)
    ↕ LiveSync plugin
CouchDB (cloud or local)
    ↕ DirectFileManipulator (livesync-commonlib)
MCP Server (this project)
    ↕ MCP protocol over HTTP
AI Agents (Claude, Copilot, custom)
```

The MCP server sits between CouchDB (or the local filesystem) and AI agents. It provides tools for interacting with an Obsidian vault.

## Modes

### Filesystem mode (`VAULT_PATH`)
- Reads `.md` files directly from a vault directory
- File watcher (debounced, 100ms per path) detects external edits
- Startup: loads persisted index, diffs mtimes against filesystem, reads only changed files

### CouchDB mode (`COUCHDB_URL`)
- Uses `DirectFileManipulator` from [livesync-commonlib](https://github.com/vrtmrz/livesync-commonlib) to read/write CouchDB documents
- Handles E2E encryption (decrypt on read, encrypt on write) when `COUCHDB_PASSPHRASE` is set
- Handles chunk reassembly (large notes are split into chunks by LiveSync)
- Path identity: reads the database's declaration (`nfc-path-identity-v1` for LiveSync 1.0.49+ vaults) before opening `DirectFileManipulator` and passes the matching `pathNormalizationVersion`; an empty database follows `COUCHDB_PATH_NORMALIZATION` (`auto` → NFC). Obfuscation and the ID scheme are reconciled against the database the same way
- Closing a manipulator also tears down its managers explicitly: the library listens for PouchDB's `close` event, but PouchDB emits `closed`, so its internal `_changes` feed would otherwise outlive `close()`
- Startup: loads persisted index, catches up via CouchDB `_changes` feed from stored `since` sequence
- Live watcher: `_changes` feed with `live: true` for real-time updates

## Search Index (`src/search.ts`)

A single `SearchIndex` class manages all indexed data in memory:

```
(plus the decrypted note text in memory for `search_notes`; substring search, no inverted index)
knownPaths: Set<string>   ─── all indexed note paths
mtimes: Map<path, number> ─── modification timestamps
tags: Map<path, string[]> ─── extracted from frontmatter + inline #tags
links: Map<path, string[]>── outgoing [[wikilinks]] and [markdown](links.md)
backlinks: Map<target, Set<source>> ─── reverse link index (case-insensitive keys)
titles: Map<path, string> ─── frontmatter title, searched with the path
hashes: Map<path, string> ─── SHA-1 of the text tags/links/title were parsed from
attachments: Map<path, {size, mtime}> ─── binary attachments, metadata only (ATTACHMENTS_ENABLED)
since: string             ─── CouchDB _changes sequence (CouchDB mode only)
```

### Persistence

Everything is serialized to a single JSON file at `DATA_DIR/<vault-hash>/search-index.json`:
- No inverted full-text index (FlexSearch was removed for memory efficiency); `search_notes` scans the in-memory text (≈120 ms round trip over ~360 notes including the catch-up; ≈100 ms for a name hit) after a `_changes` catch-up from the index's own sequence, and never persists content to disk
- Metadata (mtimes, tags, links, titles, hashes, since) and the `PARSER_VERSION` that produced it. `update()` skips parsing a note whose text hashes the same as when its saved metadata was produced, so a restart only parses new and changed notes; metadata from another parser version is parsed again
- Encrypted with AES-256-GCM when `COUCHDB_PASSPHRASE` is set
- Saved every 5 minutes + on graceful shutdown
- Concurrent saves guarded by a lock flag

### Startup flow

**CouchDB mode:**
```
Load persisted index from disk
  ↓ (has since?)
catchUp(since) via _changes feed
  → process updates (searchIndex.update)
  → process deletes (searchIndex.remove)
  → store new since
  ↓
Start live _changes watcher (since: current)
  → updates since on each change
```

**Filesystem mode:**
```
Load persisted index from disk
  ↓
Diff mtimes against filesystem
  → remove stale entries (deleted files)
  → read only changed/new files
  ↓
Start fs.watch (debounced, reads through vault.readNote for symlink safety)
```

**No persisted index (first startup or corrupted):**
```
CouchDB: catchUp(since: "0") → replays all changes
Filesystem: full scan of all .md files
```

### Fault tolerance
- Wrong passphrase / corrupted index: `loadFromDisk` catches errors, falls back to full rebuild
- DB nuked (invalid `since`): `catchUp` errors, clears index, rebuilds from `since: "0"`
- Volume nuked: no persisted index, full rebuild; auth tokens lost (users re-authenticate)
- Crash during save: concurrent save guard prevents corruption; next restart rebuilds

## Vault Backend (`src/vault-backend.ts`)

Interface shared by both modes:

```typescript
interface VaultBackend {
    init(): Promise<void>;
    close(): Promise<void>;
    readNote(path: string): Promise<string | null>;
    writeNote(path: string, content: string): Promise<boolean>;
    deleteNote(path: string): Promise<boolean>;
    moveNote(from: string, to: string): Promise<boolean>;
    getMetadata(path: string): Promise<NoteInfo | null>;
    listNotes(folder?: string): Promise<string[]>;
    listNotesWithMtime(folder?: string): Promise<NoteListing[]>;
    watchChanges?(callback): void;          // live changes
    catchUp?(since, callback): Promise<string>; // CouchDB only
}
```

### LocalVault (`src/vault-local.ts`)
- `safePath()` resolves symlinks and blocks traversal
- Per-note `KeyedLock` keyed by the folded real path: `editNote()` reads and writes under it, and writes, deletes and moves take it too
- Writes go to a hidden `.<random>.obsidian-mcp.tmp` file in the same folder, renamed into place (or linked, for a create)
- `listNotesWithMtime()` uses glob + stat in parallel
- Filters `.obsidian/` directory

### CouchDB Vault (`src/vault.ts`)
- `DirectFileManipulator` for all CouchDB operations
- `validatePath()` blocks null bytes, `..`, absolute paths, length > 1000
- `catchUp()` uses PouchDB `_changes` API directly (same selector as live watcher)
- `watchChanges()` uses `beginWatch` for live `_changes` feed
- Shared `docToChange()` and `mdFilter()` helpers for both catch-up and live watch

### Folder scopes (`src/read-scope.ts`, `src/vault-readscope.ts`, `src/write-scope.ts`)
`READ_FOLDERS` is enforced where paths enter, so tools don't check it themselves:
- `readScopedVault()` wraps the backend: hidden paths read as absent, and writes to them throw
- `SearchIndex` drops hidden paths in `loadFromDisk()`, `update()` and `updateAttachment()`, so everything computed from the index covers visible files only
- `Vault` gets the same predicate (`isReadable`) and skips hidden files in the change feeds before `getByMeta` loads their chunks
- `refuseWrite()` is what write tools and plugins ask: `checkWrite` for `WRITE_FOLDERS`, then the vault's `isReadable`, before looking whether the file exists. The two variables are checked separately, so a write needs both to allow it
- `showsFolder()` lets a listing of a folder with nothing visible in it answer without touching the folder

A new tool that goes through the vault and the index is covered; `read-scope-leak.test.ts` fails until it has calls there.

## Authentication (`src/auth.ts`)

Self-contained OAuth 2.1 provider with PKCE:

```
Agent connects → /oauth/authorize → password page → /oauth/approve
  → redirect with code → /oauth/token (PKCE verified) → access + refresh tokens
```

- Rate limiting with exponential backoff (capped at ~85 min)
- CSRF tokens rotated on each failed attempt
- Token persistence to disk (0600 permissions)
- Periodic cleanup of expired tokens and unused clients
- Also accepts static `Bearer <MCP_AUTH_TOKEN>` for non-OAuth clients

## MCP sessions (`src/session-lifecycle.ts`)

FastMCP/mcp-proxy keep a streamable-HTTP session until the client sends `DELETE`, each with an unbounded event store. Two bounds:

- `BoundedEventStore` is one capped pool (1000 events / 8 MiB), always on. Each session gets its own view, attached to its transport in FastMCP's `connect` event; the store handed to mcp-proxy keeps nothing, so a failed attachment costs resumption, not memory. Event ids are `<stream>_<random session key>_<session sequence>`; a view replays only ids under its own key that it issued.
- `SessionReaper` closes sessions whose `initialize` was rejected after a grace period, always, and, only when `MCP_SESSION_IDLE_TIMEOUT_SECONDS` is set (off by default), sessions with no authenticated `POST` for that long (the authenticate hook records activity after success). Opt-in because a client that does not re-initialize after a 404 keeps failing. Legacy `/sse` sessions are exempt from the idle close.

## Tools (`src/tools.ts`)

10 tools registered via FastMCP:

| Tool | Reads from | Writes to |
|---|---|---|
| `read_note` | vault | — |
| `write_note` | — | vault + index |
| `edit_note` | vault | vault + index |
| `list_notes` | index (fallback: vault) | — |
| `list_folders` | index (fallback: vault) | — |
| `list_tags` | index | — |
| `search_notes` | index (in-memory text, catch-up first) | — |
| `get_note_metadata` | vault + index (backlinks) | — |
| `move_note` | vault | vault + index |
| `delete_note` | — | vault + index |

Plugins (`src/plugins.ts`, off unless `PLUGINS` is set) add more tools at startup, after the built-in ones, never under a built-in tool's name. Their vault access goes through a guarded wrapper that refuses non-string paths and content, applies `READ_ONLY`, and then calls the same functions the built-in write tools call (`writeNoteChecked`, `editNoteChecked`, `deleteNoteChecked`, `moveNoteChecked` in `tools.ts`), so the `WRITE_FOLDERS` checks, retry budget and answers are one code path.

## Build (`tsup.config.ts`)

livesync-commonlib is a Deno-style TypeScript library compiled for Node via tsup/esbuild:

- `@lib/` alias → `lib/livesync-commonlib/src/`
- `@/` alias → `src/stubs/` (Node stubs for browser-only code)
- Extension resolution: tries `.ts`, then `/index.ts`
- Stubs: svelte, events, KeyValueDB, hub, logger (not used in headless mode)
- `pouchdb-browser` → `pouchdb-http` (no IndexedDB in Node)
- `bgWorker` → mock (no web workers in Node)
- Navigator polyfill in banner

## Dependencies

- **livesync-commonlib** (git submodule) — CouchDB document handling, chunk reassembly, E2E encryption
- **FastMCP** — MCP server framework
- **Hono** — HTTP framework (used by FastMCP, we add OAuth routes)
- **PouchDB** — CouchDB client (transitive via livesync-commonlib)
