import { FastMCP } from "fastmcp";
import { join, sep } from "path";
import { createHash } from "crypto";
import { watch, readFileSync, statSync } from "fs";
import { stat } from "fs/promises";
import { setGlobalLogFunction, LEVEL_INFO } from "octagonal-wheels/common/logger";
import { mountPasswordAuth, safeEqual } from "./auth.js";
import { BearerGuard } from "./bearer-guard.js";
import { gateSessionRoutes, type Authorize } from "./request-gate.js";
import { SearchIndex } from "./search.js";
import { applyIndexChange, pruneGhosts } from "./index-sync.js";
import { buildAllowedHosts, isHostAllowed, isOriginAllowed } from "./host-guard.js";
import { readOnlyVault } from "./vault-readonly.js";
import { readScopedVault } from "./vault-readscope.js";
import { registerTools } from "./tools.js";
import { describeFolders, parseWriteFolders, writeScopeWarnings, type WriteScope } from "./write-scope.js";
import { describeReadScope, isReadable, parseReadFolders, readScopeWarnings, visibleWriteRules, type ReadScope } from "./read-scope.js";
import { parseAttachmentExtensions, isValidAttachmentPath } from "./attachment-path.js";
import { registerAttachmentTools, ATTACHMENT_WRITE_TOOLS, formatBytes } from "./attachment-tools.js";
import { UploadRegistry, mountAttachmentUpload } from "./uploads.js";
import { embedInNote } from "./embed.js";
import { redactCredentials, describeError, describeLogMessage } from "./redact.js";
import { mountWebUI } from "./web.js";
import { parseCfAccessConfig, createCfAccessVerifier } from "./cf-access.js";
import { parsePathNormalization, type PathNormalizationSetting } from "./path-identity-config.js";
import { declareUtf8Charset } from "./http-charset.js";
import { noteLinker, parseNoteLinks, resolveOpenPage } from "./deeplink.js";
import { mountOpenPage } from "./open-page.js";
import { keepSseStreamsAlive, parseSseKeepAlive } from "./sse-keepalive.js";
import { dataDirectories } from "./data-dir.js";
import { loadPlugins, parsePluginPolicy, pluginDirectory, trackToolNames, type PluginPolicy } from "./plugins.js";
import { BoundedEventStore, SessionReaper, UnboundEventStore, bindSessionEventStore, isStreamableHttpTransport, parseSessionIdleTimeout } from "./session-lifecycle.js";

// Suppress livesync-commonlib logs that expose vault file paths in production.
// Set LOG_LEVEL=debug to see all library logs during development.
const debugLogging = process.env.LOG_LEVEL === "debug";
setGlobalLogFunction((message, level = LEVEL_INFO) => {
    if (level < LEVEL_INFO) return;
    if (!debugLogging && typeof message === "string") {
        if (/^(GET|PUT|DELETE|WATCH|FOLLOW|Sensible merge|Object merge):/.test(message)) return;
        if (message.includes("replicator") || message.includes("Replicator") || message.includes("ReplicatorService")) return;
    }
    // The library also logs raw Error objects and other values, not only strings.
    console.log(describeLogMessage(message, debugLogging));
});

// --- Configuration from environment ---
const VAULT_PATH = process.env.VAULT_PATH; // Local mode: path to vault directory
const COUCHDB_URL = process.env.COUCHDB_URL;
const COUCHDB_USER = process.env.COUCHDB_USER ?? "admin";
const COUCHDB_PASSWORD = process.env.COUCHDB_PASSWORD;
const COUCHDB_DATABASE = process.env.COUCHDB_DATABASE ?? "obsidian";
const COUCHDB_PASSPHRASE = process.env.COUCHDB_PASSPHRASE || undefined;
const COUCHDB_OBFUSCATE_PROPERTIES = process.env.COUCHDB_OBFUSCATE_PROPERTIES === "true";
const COUCHDB_ID_DERIVATION_KEY = process.env.COUCHDB_ID_DERIVATION_KEY || undefined;
const COUCHDB_CASE_SENSITIVE = process.env.COUCHDB_CASE_SENSITIVE === "true";
const COUCHDB_PATH_NORMALIZATION = process.env.COUCHDB_PATH_NORMALIZATION;
const VAULT_NAME = process.env.VAULT_NAME ?? "MyVault";
const PORT = parseInt(process.env.PORT ?? "8787");
// Trailing slashes would give //oauth/... and //.well-known/... URLs; empty means unset.
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, "");
/** Path of the MCP endpoint; the protected resource clients connect to is BASE_URL + MCP_ENDPOINT. */
const MCP_ENDPOINT = "/mcp";
const AUTH_TOKEN = process.env.MCP_AUTH_TOKEN;
// Note links go through BASE_URL/open when it is a public https URL (see deeplink.ts).
let NOTE_LINKS_OPEN_PAGE: string | undefined;
try {
    const setting = parseNoteLinks(process.env.NOTE_LINKS);
    NOTE_LINKS_OPEN_PAGE = resolveOpenPage(setting, process.env.BASE_URL ? BASE_URL : undefined);
    console.log(NOTE_LINKS_OPEN_PAGE
        ? `Note links: https, through ${NOTE_LINKS_OPEN_PAGE} (NOTE_LINKS=${setting}).`
        : `Note links: obsidian:// (NOTE_LINKS=${setting}${setting === "auto" ? "; BASE_URL is not a public https URL" : ""}).`);
} catch (err) {
    console.error((err as Error).message);
    process.exit(1);
}
const noteLink = noteLinker(VAULT_NAME, NOTE_LINKS_OPEN_PAGE);
const READ_ONLY = process.env.READ_ONLY === "true";
const WEB_HOSTNAME = process.env.WEB_HOSTNAME?.trim().toLowerCase() || undefined;
// Plugins (see plugins.ts): off unless PLUGINS names some, or is `all`.
let PLUGINS: PluginPolicy;
try {
    PLUGINS = parsePluginPolicy(process.env.PLUGINS);
} catch (err) {
    console.error((err as Error).message);
    process.exit(1);
}
let READ_FOLDERS: ReadScope;
let WRITE_FOLDERS: WriteScope;
try {
    READ_FOLDERS = parseReadFolders(process.env.READ_FOLDERS);
    const writeFolders = parseWriteFolders(process.env.WRITE_FOLDERS);
    WRITE_FOLDERS = visibleWriteRules(writeFolders, READ_FOLDERS);
    for (const warning of [...readScopeWarnings(READ_FOLDERS), ...writeScopeWarnings(writeFolders)]) console.warn(warning);
    if (READ_FOLDERS) console.log(`READ_FOLDERS: ${describeReadScope(READ_FOLDERS)}.`);
    if (writeFolders && !READ_ONLY) console.log(`WRITE_FOLDERS: writes restricted to ${describeFolders(writeFolders)}.`);
} catch (err) {
    console.error((err as Error).message);
    process.exit(1);
}
const isReadablePath = (path: string) => isReadable(path, READ_FOLDERS);

// Attachments (images, PDFs, audio, video) are opt-in.
const ATTACHMENTS_ENABLED = process.env.ATTACHMENTS_ENABLED === "true";
function parsePositiveInt(name: string, fallback: number): number {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0) {
        console.error(`${name} must be a positive integer, got '${raw}'.`);
        process.exit(1);
    }
    return n;
}
const ATTACHMENT_MAX_BYTES = parsePositiveInt("ATTACHMENT_MAX_BYTES", 20 * 1024 * 1024);
// Inline base64 costs ~1 output token per 2.5 bytes; 32 KB is already ~13k tokens.
const ATTACHMENT_INLINE_MAX_BYTES = parsePositiveInt("ATTACHMENT_INLINE_MAX_BYTES", 32 * 1024);
const ATTACHMENT_UPLOAD_TTL_SECONDS = parsePositiveInt("ATTACHMENT_UPLOAD_TTL_SECONDS", 600);
// Sessions with no authenticated POST for this long are closed (see session-lifecycle.ts).
// 0, the default, keeps them until the client sends DELETE.
const MCP_SESSION_IDLE_TIMEOUT_SECONDS = (() => {
    try {
        return parseSessionIdleTimeout(process.env.MCP_SESSION_IDLE_TIMEOUT_SECONDS);
    } catch (err) {
        console.error((err as Error).message);
        process.exit(1);
    }
})();
// Idle event streams get a `: keepalive` comment this often (see sse-keepalive.ts); 0 turns it off.
const MCP_SSE_KEEPALIVE_SECONDS = (() => {
    try {
        return parseSseKeepAlive(process.env.MCP_SSE_KEEPALIVE_SECONDS);
    } catch (err) {
        console.error((err as Error).message);
        process.exit(1);
    }
})();
let ATTACHMENT_EXTENSIONS: Set<string>;
try {
    ATTACHMENT_EXTENSIONS = parseAttachmentExtensions(process.env.ATTACHMENT_EXTENSIONS);
} catch (err) {
    console.error((err as Error).message);
    process.exit(1);
}

// Extra instructions appended to the MCP `instructions` string.
// File wins if both are set (loud warning); missing file is fatal.
const MCP_INSTRUCTIONS_FILE = process.env.MCP_INSTRUCTIONS_FILE?.trim() || undefined;
const MCP_INSTRUCTIONS_ENV = process.env.MCP_INSTRUCTIONS?.trim() || undefined;
let MCP_EXTRA_INSTRUCTIONS: string | undefined;
const MCP_INSTRUCTIONS_MAX_BYTES = 32 * 1024;
if (MCP_INSTRUCTIONS_FILE) {
    try {
        const size = statSync(MCP_INSTRUCTIONS_FILE).size;
        if (size > MCP_INSTRUCTIONS_MAX_BYTES) {
            throw new Error(`file is ${size} bytes, exceeds ${MCP_INSTRUCTIONS_MAX_BYTES} byte cap`);
        }
        MCP_EXTRA_INSTRUCTIONS = readFileSync(MCP_INSTRUCTIONS_FILE, "utf8").trim() || undefined;
    } catch (err) {
        console.error(`Failed to read MCP_INSTRUCTIONS_FILE (${MCP_INSTRUCTIONS_FILE}): ${(err as Error).message}`);
        process.exit(1);
    }
    if (MCP_INSTRUCTIONS_ENV) {
        console.warn("MCP_INSTRUCTIONS_FILE is set; ignoring MCP_INSTRUCTIONS env var.");
    }
} else if (MCP_INSTRUCTIONS_ENV) {
    MCP_EXTRA_INSTRUCTIONS = MCP_INSTRUCTIONS_ENV;
}

// --- Initialize vault (local or remote) ---
import type { VaultBackend, AttachmentChangeCallback } from "./vault-backend.js";

let vault: VaultBackend;

if (VAULT_PATH) {
    const { LocalVault } = await import("./vault-local.js");
    // The folder checks see requested paths, so neither writes nor reads may follow symlinks elsewhere.
    const local = new LocalVault(VAULT_PATH, { refuseSymlinkWrites: WRITE_FOLDERS !== null || READ_FOLDERS !== null, hideSymlinks: READ_FOLDERS !== null, isReadable: isReadablePath });
    for (const { folder, visible } of READ_FOLDERS ?? []) {
        if (visible && (await local.crossesSymlink(folder))) console.warn(`READ_FOLDERS: '${folder}' is reached through a symlink, so nothing in it is shown. List the folder it leads to, if that is in the vault.`);
    }
    vault = local;
    console.log(`Local mode: ${VAULT_PATH}`);
} else if (COUCHDB_URL) {
    if (!COUCHDB_PASSWORD) {
        console.error("COUCHDB_PASSWORD is required in remote mode.");
        process.exit(1);
    }
    const { Vault } = await import("./vault.js");
    let pathNormalization: PathNormalizationSetting;
    try {
        pathNormalization = parsePathNormalization(COUCHDB_PATH_NORMALIZATION);
    } catch (err) {
        console.error((err as Error).message);
        process.exit(1);
    }
    vault = new Vault({
        couchdbUrl: COUCHDB_URL,
        couchdbUser: COUCHDB_USER,
        couchdbPassword: COUCHDB_PASSWORD,
        database: COUCHDB_DATABASE,
        passphrase: COUCHDB_PASSPHRASE,
        obfuscatePaths: COUCHDB_OBFUSCATE_PROPERTIES,
        idDerivationKey: COUCHDB_ID_DERIVATION_KEY,
        caseSensitive: COUCHDB_CASE_SENSITIVE,
        pathNormalization,
        isReadable: READ_FOLDERS ? isReadablePath : undefined,
    });
    console.log(`Remote mode: ${redactCredentials(COUCHDB_URL)}`);
} else {
    console.error("Set VAULT_PATH for local mode or COUCHDB_URL for remote mode.");
    process.exit(1);
}

try {
    await vault.init();
} catch (err) {
    console.error(`Failed to open the vault: ${describeError(err, debugLogging)}`);
    process.exit(1);
}
console.log("Vault ready.");

// Everything below sees only what READ_FOLDERS shows.
vault = readScopedVault(vault, READ_FOLDERS);

// READ_ONLY also hides the write tools (see registerTools); wrapping the backend
// makes any write that bypasses the tools fail too.
if (READ_ONLY) vault = readOnlyVault(vault);

// --- Per-vault data directory ---
const { base: baseDataDir, forPlugins: pluginDataDir } = dataDirectories(process.env);
const vaultId = createHash("sha256").update(VAULT_NAME).digest("hex").slice(0, 12);
const dataDir = join(baseDataDir, vaultId);

// --- Search index ---
const indexPath = join(dataDir, "search-index.json");
const searchIndex = new SearchIndex(indexPath, COUCHDB_PASSPHRASE, isReadablePath);

// Load persisted metadata from disk
await searchIndex.loadFromDisk();
if (debugLogging) {
    console.log(`[debug] Persisted metadata: ${searchIndex.size} notes, since: ${searchIndex.since || "(none)"}`);
}
// The persisted file carries metadata (paths, mtimes, tags, links) but no note
// text, since bodies are never written to disk. Keep that metadata serveable
// right away — list_notes, tags and backlinks answer from the first request —
// and re-read every body from sequence zero to repopulate the in-memory search
// text. A from-zero _changes pass refreshes metadata and removes notes deleted
// while the server was down, so nothing kept from disk goes stale. (Clearing
// here instead would discard the metadata and leave list_notes empty on a
// path-obfuscated vault until the full rebuild finishes.)
if (searchIndex.size > 0 && searchIndex.contentCount < searchIndex.size) {
    console.log(`Persisted metadata for ${searchIndex.size} notes has no text; re-reading note bodies from the start so search_notes covers every note (metadata stays serveable meanwhile).`);
    searchIndex.since = "0";
} else if (searchIndex.size === 0) {
    // Nothing indexed: resuming mid-feed would miss notes that READ_FOLDERS hid when the sequence was saved.
    searchIndex.since = "0";
}

// Attachments are only indexed while the feature is on. Off: drop any left
// from an earlier run so the persisted file stops carrying their paths. On:
// the re-read from sequence zero above also reports every attachment,
// including those added while the feature was off.
if (!ATTACHMENTS_ENABLED) searchIndex.clearAttachments();
const onAttachmentChange: AttachmentChangeCallback | undefined = ATTACHMENTS_ENABLED
    ? (path, info) => {
        if (info) searchIndex.updateAttachment(path, info.size, info.mtime);
        else searchIndex.removeAttachment(path);
    }
    : undefined;

// Sync metadata in background (server starts immediately)
async function rebuildIndex() {
    const start = performance.now();

    if (COUCHDB_URL && vault.catchUp) {
        const since = searchIndex.since || "0";
        if (debugLogging) console.log(`[debug] CouchDB catch-up from since: ${since}`);
        let changes = 0;
        // Ghosts (notes that vanished while the server was down) can only be among
        // the paths already loaded from the persisted file: a from-zero pass
        // re-delivers every live note, so a loaded path it does not deliver is
        // gone. A remote "Rebuild database" recreates the DB with no tombstones to
        // replay, so this is the only way to catch those deletions. Snapshot the
        // loaded paths up front and track which the pass re-delivers; limiting the
        // prune to pre-existing paths means a note the live watcher adds mid-pass
        // is never pruned.
        const preexisting = new Set(searchIndex.listPaths());
        const seen = new Set<string>();
        const preexistingAttachments = new Set(searchIndex.listAttachments().map((a) => a.path));
        const seenAttachments = new Set<string>();
        const countingAttachment: AttachmentChangeCallback | undefined = onAttachmentChange
            ? (path, info) => {
                changes++;
                if (info) seenAttachments.add(path); else seenAttachments.delete(path);
                onAttachmentChange(path, info);
            }
            : undefined;
        let fromZero = since === "0";
        const onBatch = async (batchSince: string, processed: number) => {
            searchIndex.since = batchSince;
            await searchIndex.saveToDisk();
            console.log(`  checkpoint: ${processed} changes processed, ${searchIndex.size} notes indexed.`);
        };
        const countingCallback = (path: string, content: string | null, mtime?: number) => {
            changes++;
            if (debugLogging) console.log(`[debug] Change: ${path} ${content !== null ? "(update)" : "(delete)"}`);
            if (content !== null) seen.add(path); else seen.delete(path);
            // content === "" is an empty-but-present note: index it, don't drop it.
            applyIndexChange(searchIndex, path, content, mtime);
        };
        try {
            const newSince = await vault.catchUp(since, countingCallback, onBatch, undefined, countingAttachment);
            searchIndex.since = newSince;
            searchIndex.lastSyncAt = Date.now();
        } catch (err) {
            // Re-read from the start, but don't clear() first: a from-zero pass
            // repopulates everything, and clearing would discard the still-serveable
            // persisted metadata and — if this retry also fails — leave an empty
            // index that the periodic save would then persist over the good copy.
            console.warn(`Catch-up failed (${describeError(err, debugLogging)}), re-reading from the start...`);
            changes = 0;
            seen.clear();
            seenAttachments.clear();
            fromZero = true;
            const newSince = await vault.catchUp("0", countingCallback, onBatch, undefined, countingAttachment);
            searchIndex.since = newSince;
            searchIndex.lastSyncAt = Date.now();
        }
        // Drop loaded paths a completed from-zero pass did not re-deliver. A note
        // the watcher adds mid-pass is never pruned (it is not in `preexisting`);
        // one the watcher re-adds between the pass and the prune is re-added by
        // the next pre-search catch-up, so any race is self-correcting.
        if (fromZero) {
            pruneGhosts(searchIndex, preexisting, seen);
            if (countingAttachment) pruneGhosts({ remove: (p) => searchIndex.removeAttachment(p) }, preexistingAttachments, seenAttachments);
        }
        if (changes > 0) {
            console.log(`Search index synced: ${changes} changes in ${((performance.now() - start) / 1000).toFixed(1)}s (${searchIndex.size} notes).`);
        } else {
            console.log(`Search index up to date (${searchIndex.size} notes).`);
        }
    } else if (VAULT_PATH) {
        const notesWithMtime = await vault.listNotesWithMtime();
        if (debugLogging) console.log(`[debug] Vault has ${notesWithMtime.length} notes`);
        if (notesWithMtime.length > 0) {
            const vaultPaths = new Set(notesWithMtime.map((n) => n.path));
            for (const p of searchIndex.listPaths()) {
                if (!vaultPaths.has(p)) searchIndex.remove(p);
            }
            console.log(`Building search index (${notesWithMtime.length} notes)...`);
            for (let i = 0; i < notesWithMtime.length; i++) {
                const { path, mtime } = notesWithMtime[i];
                const content = await vault.readNote(path);
                // Index empty notes too (content === ""); readNote returns null only if absent.
                if (content !== null) searchIndex.update(path, content, mtime);
                if (notesWithMtime.length > 100 && (i + 1) % 500 === 0) {
                    console.log(`  indexed ${i + 1}/${notesWithMtime.length}...`);
                }
            }
            console.log(`Search index built: ${searchIndex.size} notes in ${((performance.now() - start) / 1000).toFixed(1)}s`);
        }
        if (ATTACHMENTS_ENABLED && vault.listAttachments) {
            searchIndex.replaceAttachments(await vault.listAttachments());
            console.log(`Attachment index built: ${searchIndex.attachmentCount} attachments.`);
        }
    }
    await searchIndex.saveToDisk();
    searchIndex.state = "ready";
    // Start the live watcher only now: the catch-up has advanced `since` to the
    // live tip, so the watcher resumes from there. Starting it at boot (before
    // the catch-up set `since`) made it replay the whole feed from seq 0
    // alongside the catch-up — a duplicate decrypt pass that roughly doubled
    // startup on large vaults. No changes are missed: the catch-up drains to the
    // current tip, the watcher continues from it.
    if (COUCHDB_URL && vault.watchChanges) startCouchDbWatcher();
}
// Fire and forget — server starts while index builds
rebuildIndex().catch((err) => {
    searchIndex.state = "failed";
    console.error(`Index rebuild failed: ${describeError(err, debugLogging)}`);
    // Still start the watcher so live updates recover: it replays from the last
    // sequence the manipulator reached (seq 0 on a cold start) and reconnects on
    // its own. On the success path the watcher is already started inside
    // rebuildIndex(); beginWatch() guards against a double start.
    if (COUCHDB_URL && vault.watchChanges) startCouchDbWatcher();
});

// --- Pre-search catch-up ---
// search_notes calls this before every search so a hit can never predate the
// vault: one `_changes` request from the index's own sequence (milliseconds
// when nothing changed), applied through the same applyIndexChange path as
// the startup rebuild and the watcher. Calls are serialized so two searches
// cannot interleave their batches. Errors are returned, never thrown: the
// search still runs on the index as it is and the status line says so.
let syncChain: Promise<unknown> = Promise.resolve();
async function syncBeforeSearch(): Promise<{ unreadable: number; error?: string }> {
    if (!(COUCHDB_URL && vault.catchUp) || searchIndex.state !== "ready") return { unreadable: 0 };
    const run = async () => {
        const stats = { unreadable: 0 };
        try {
            const newSince = await vault.catchUp!(
                searchIndex.since || "0",
                (path, content, mtime) => applyIndexChange(searchIndex, path, content, mtime),
                undefined,
                stats,
                onAttachmentChange,
            );
            searchIndex.since = newSince;
            searchIndex.lastSyncAt = Date.now();
            return { unreadable: stats.unreadable };
        } catch (err) {
            // Log the detail (credentials redacted) server-side; the status line
            // shown to the client gets a short reason, not a raw backend error
            // that would disclose internal hostnames or URLs.
            console.warn(`Pre-search catch-up failed: ${describeError(err, debugLogging)}`);
            return { unreadable: stats.unreadable, error: "CouchDB sync error" };
        }
    };
    const result = syncChain.then(run, run);
    syncChain = result.catch(() => undefined);
    return result;
}

// --- Watch for external changes ---
let fsWatcher: ReturnType<typeof watch> | null = null;
if (VAULT_PATH) {
    // Local mode: watch filesystem for changes from Obsidian
    const pending = new Map<string, ReturnType<typeof setTimeout>>();
    fsWatcher = watch(VAULT_PATH, { recursive: true }, (event, filename) => {
        if (!filename) return;
        const changedPath = filename.split(sep).join("/");
        if (ATTACHMENTS_ENABLED && isValidAttachmentPath(changedPath)) {
            if (pending.has(changedPath)) clearTimeout(pending.get(changedPath)!);
            pending.set(changedPath, setTimeout(() => handleAttachmentChange(changedPath), 100));
            return;
        }
        if (!filename.endsWith(".md")) return;
        const notePath = changedPath;
        if (notePath.startsWith(".obsidian/") || notePath.includes("/.obsidian/")) return;

        // Debounce: coalesce rapid events for the same file (Obsidian fires 2-3 per save)
        if (pending.has(notePath)) clearTimeout(pending.get(notePath)!);
        pending.set(notePath, setTimeout(() => handleFileChange(notePath), 100));
    });

    async function handleFileChange(notePath: string) {
        pending.delete(notePath);
        try {
            const content = await vault.readNote(notePath);
            if (content !== null) {
                const s = await stat(join(VAULT_PATH!, notePath));
                searchIndex.update(notePath, content, s.mtimeMs);
            } else {
                searchIndex.remove(notePath);
            }
        } catch {
            // File deleted or path blocked by safePath
            searchIndex.remove(notePath);
        }
    }
    async function handleAttachmentChange(path: string) {
        pending.delete(path);
        try {
            const info = await vault.getAttachmentInfo(path);
            if (info) searchIndex.updateAttachment(path, info.size, info.mtime);
            else searchIndex.removeAttachment(path);
        } catch {
            searchIndex.removeAttachment(path);
        }
    }
    console.log("Watching vault for external changes.");
}

// Remote mode: watch the CouchDB _changes feed for LiveSync updates. Called from
// rebuildIndex() after the initial catch-up, so the watcher resumes from the
// caught-up `since` rather than replaying the whole feed from seq 0.
function startCouchDbWatcher() {
    vault.watchChanges!((path: string, content: string | null, mtime?: number, seq?: string | number) => {
        if (debugLogging) console.log(`[debug] CouchDB ${content === null ? "delete" : "change"}: ${path}`);
        // content === "" is an empty-but-present note: index it, don't drop it.
        applyIndexChange(searchIndex, path, content, mtime);
        if (seq) {
            searchIndex.since = String(seq);
            searchIndex.lastSyncAt = Date.now();
        }
    }, onAttachmentChange);
    console.log("Watching CouchDB for LiveSync changes.");
}

// --- MCP Server ---
const ATTACHMENT_INSTRUCTIONS = ATTACHMENTS_ENABLED
    ? " Images, PDFs, audio and video can be stored as attachments: whenever you can make an HTTP request, use create_attachment_upload and PUT the file to the returned URL; write_attachment (base64) is a slow fallback for tiny files only. Pass embed_in_note to append the file to a note in the same call, or embed it yourself with ![[path]]."
    : "";
// Obsidian opens a note at a heading when `file` ends in #<heading>, encoded like the rest of it.
const HEADING_LINKS = " To link to a section of a note, append %23 and the URL-encoded heading to the file value.";
const LINK_INSTRUCTIONS = NOTE_LINKS_OPEN_PAGE
    ? ` Every tool response includes a link that opens the note in Obsidian. Always show this link to the user using the format [${NOTE_LINKS_OPEN_PAGE}#vault=...&file=...](${NOTE_LINKS_OPEN_PAGE}#vault=...&file=...) so it is both clickable and visible as a URL.${HEADING_LINKS}`
    : " Every tool response includes an Obsidian deep link. Always show this link to the user using the format [obsidian://open?vault=...&file=...](obsidian://open?vault=...&file=...) so it is both clickable and visible as a URL." + HEADING_LINKS;
const BASE_INSTRUCTIONS = "Access and manage an Obsidian vault. You can read, write, list, search, move, and delete markdown notes." + ATTACHMENT_INSTRUCTIONS + LINK_INSTRUCTIONS;
const serverOptions: ConstructorParameters<typeof FastMCP>[0] = {
    name: "obsidian-sync-mcp",
    version: process.env.npm_package_version ?? "0.0.0",
    instructions: MCP_EXTRA_INSTRUCTIONS ? `${BASE_INSTRUCTIONS}\n\n${MCP_EXTRA_INSTRUCTIONS}` : BASE_INSTRUCTIONS,
};

// Session lifecycle (see session-lifecycle.ts). The authenticate hooks below run
// on every POST to the MCP endpoint and, once the request is authenticated,
// stamp the session's last activity.
let sessionReaper: SessionReaper | undefined;
// One capped pool for all sessions instead of mcp-proxy's unbounded store per
// session; each session gets its own view of it at connect (see server.on("connect")).
const eventPool = new BoundedEventStore({ maxEvents: 1000, maxBytes: 8 * 1024 * 1024 });
let unboundStoreWarned = false;
const unboundEventStore = new UnboundEventStore(() => {
    if (unboundStoreWarned) return;
    unboundStoreWarned = true;
    console.warn("WARNING: an MCP session is using the unbound event store: stream resumption (Last-Event-ID) is disabled for it. The SDK transport no longer has the shape bindSessionEventStore expects.");
});

// Auth
import type { AuthHandle } from "./auth.js";
let auth: AuthHandle | null = null;
/** Throws the Response to send when the request may not use the MCP transport. */
let authorize: Authorize;

if (AUTH_TOKEN) {
    const bearerGuard = new BearerGuard(AUTH_TOKEN);
    authorize = async (req) => {
        const header = req.headers["authorization"];
        // Accept OAuth-issued tokens (for Claude Web/Desktop/Mobile), even
        // while the static token is locked out.
        if (auth?.validateToken(header)) return;
        // Accept static Bearer token (for curl, MCP Inspector, custom agents),
        // with the same lockout as the password page (GHSA-pvcr-c8hh-6qh3).
        // While locked it isn't compared, so a guess learns nothing.
        // RFC 9728: point clients at the metadata for this endpoint, whose
        // `resource` is the URL they connected to (BASE_URL/mcp). Antigravity
        // refuses a resource that doesn't match it (#75). The root document
        // stays as it was for clients that probe /.well-known directly.
        const wwwAuthenticate = `Bearer resource_metadata="${BASE_URL}/.well-known/oauth-protected-resource${MCP_ENDPOINT}"`;
        const guess = bearerGuard.counts(header, auth?.issuedToken(header) ?? false);
        const retryAfterMs = bearerGuard.retryAfterMs();
        if (retryAfterMs > 0 && guess) {
            // 401, not 429: an OAuth client whose token the server lost then
            // logs in again (MCP clients re-authorize on a 401 only), and the
            // right token is answered like any other, so nothing is learned.
            const seconds = Math.ceil(retryAfterMs / 1000);
            throw new Response(`Too many failed attempts. Try again in ${seconds} seconds.`, { status: 401, headers: { "Retry-After": String(seconds), "WWW-Authenticate": wwwAuthenticate } });
        }
        const expected = `Bearer ${AUTH_TOKEN}`;
        if (header && safeEqual(header, expected)) return;
        if (guess) bearerGuard.fail();
        throw new Response("Unauthorized", { status: 401, headers: { "WWW-Authenticate": wwwAuthenticate } });
    };
    console.log("Auth enabled (password-gated OAuth).");
} else {
    // No token: enforce a Host-header allowlist so the "local only" precondition
    // actually holds. Without this, DNS rebinding lets any website the operator
    // visits reach the tool surface (CWE-350) even on a loopback bind, because
    // the browser still sends the attacker's hostname in Host. Defaults to
    // localhost; MCP_ALLOWED_HOSTS extends it for legit LAN/private-network use.
    const allowedHosts = buildAllowedHosts(process.env.MCP_ALLOWED_HOSTS);
    authorize = async (req) => {
        // Host check defeats DNS rebinding; Origin check defeats a direct
        // cross-origin browser fetch to loopback (the transport sends wildcard CORS).
        if (!isHostAllowed(req.headers["host"], allowedHosts)) {
            throw new Response("Forbidden: Host not allowed", { status: 403 });
        }
        if (!isOriginAllowed(req.headers["origin"], allowedHosts)) {
            throw new Response("Forbidden: cross-origin request rejected", { status: 403 });
        }
    };
    console.log(`Auth disabled — accepting only local Host/Origin headers: ${[...allowedHosts].join(", ")}. Set MCP_ALLOWED_HOSTS to add hosts, or MCP_AUTH_TOKEN for authenticated remote access.`);
    const host = process.env.HOST ?? "0.0.0.0";
    if (host === "0.0.0.0") {
        console.warn("WARNING: No authentication and listening on all interfaces. Browser attacks (DNS rebinding and cross-origin fetch) are blocked by the Host/Origin checks, but any non-browser client that can reach this port has full vault access. Set MCP_AUTH_TOKEN, or HOST=127.0.0.1 to bind to loopback only.");
    }
}

if (WEB_HOSTNAME) {
    const innerAuthorize = authorize;
    authorize = async (req) => {
        // The dedicated web UI hostname never serves MCP.
        if ((req.headers["host"] ?? "").toLowerCase().replace(/:\d+$/, "") === WEB_HOSTNAME) {
            throw new Response("Not found", { status: 404 });
        }
        return innerAuthorize(req);
    };
}

serverOptions.authenticate = async (req: import("http").IncomingMessage) => {
    await authorize(req);
    sessionReaper?.touch(req.headers["mcp-session-id"]);
    return { authenticated: true };
};
// fastmcp calls authenticate on POST /mcp (after reading the body) and new sessions only; see request-gate.ts.
gateSessionRoutes(authorize, MCP_ENDPOINT);

const server = new FastMCP(serverOptions);
const toolNames = trackToolNames(server);

// --- Web UI (browser view/editor under /web) ---
// Gated by Cloudflare Access (CF_ACCESS_TEAM_DOMAIN + CF_ACCESS_AUD) when set,
// otherwise by a password (WEB_PASSWORD or MCP_AUTH_TOKEN). WEB_UI=false turns it off.
if (process.env.WEB_UI !== "false") {
    let cfAccessConfig: ReturnType<typeof parseCfAccessConfig> = null;
    try {
        cfAccessConfig = parseCfAccessConfig(process.env);
    } catch (err) {
        console.error((err as Error).message);
        process.exit(1);
    }
    const webPassword = process.env.WEB_PASSWORD || AUTH_TOKEN;
    if (cfAccessConfig || webPassword) {
        mountWebUI(server.getApp(), {
            vault,
            searchIndex,
            vaultName: VAULT_NAME,
            password: webPassword,
            cfAccess: cfAccessConfig ? createCfAccessVerifier(cfAccessConfig) : undefined,
            baseUrl: BASE_URL,
            webHostname: WEB_HOSTNAME,
            readOnly: READ_ONLY,
            writeFolders: WRITE_FOLDERS,
            syncBeforeSearch: COUCHDB_URL ? syncBeforeSearch : undefined,
        });
    } else {
        console.log("Web UI disabled: set CF_ACCESS_TEAM_DOMAIN + CF_ACCESS_AUD, or MCP_AUTH_TOKEN/WEB_PASSWORD (WEB_UI=false silences this).");
    }
}

if (AUTH_TOKEN) {
    const tokenPath = join(dataDir, "auth-tokens.json");
    auth = mountPasswordAuth(server.getApp(), BASE_URL, AUTH_TOKEN, tokenPath, MCP_ENDPOINT);
    await auth.loadTokens();
}

// Static and public (it serves no data), so mounted whether or not auth is on.
mountOpenPage(server.getApp());

// --- Tools ---
registerTools(server, vault, searchIndex, noteLink, READ_ONLY, WRITE_FOLDERS, COUCHDB_URL ? syncBeforeSearch : undefined);

if (ATTACHMENTS_ENABLED) {
    const uploadRegistry = new UploadRegistry({ ttlMs: ATTACHMENT_UPLOAD_TTL_SECONDS * 1000 });
    const logAttachmentError = (path: string, err: unknown) => {
        console.error(`Attachment upload failed${debugLogging ? ` (${path})` : ""}: ${describeError(err, debugLogging)}`);
    };
    registerAttachmentTools(server, {
        vault,
        searchIndex,
        noteLink,
        readOnly: READ_ONLY,
        writeFolders: WRITE_FOLDERS,
        allowedExtensions: ATTACHMENT_EXTENSIONS,
        maxBytes: ATTACHMENT_MAX_BYTES,
        base64MaxBytes: ATTACHMENT_INLINE_MAX_BYTES,
        registry: uploadRegistry,
        baseUrl: BASE_URL,
        onEmbedError: logAttachmentError,
    });
    if (!READ_ONLY) {
        // The route has no other auth: the single-use token in the URL is the credential.
        mountAttachmentUpload(server.getApp(), {
            registry: uploadRegistry,
            vault,
            onWritten: (path, size) => {
                searchIndex.updateAttachment(path, size, Date.now());
                if (debugLogging) console.log(`[debug] attachment upload: ${path} (${size} bytes)`);
            },
            onEmbed: (path, embed) => embedInNote(vault, searchIndex, WRITE_FOLDERS, noteLink, path, embed, logAttachmentError),
            onError: logAttachmentError,
        });
    }
    console.log(
        READ_ONLY
            ? "Attachments enabled (read-only: get_attachment_metadata only)."
            : `Attachments enabled: ${ATTACHMENT_WRITE_TOOLS.join(", ")}; uploads up to ${formatBytes(ATTACHMENT_MAX_BYTES)} via ${BASE_URL}/attachments/upload/<token>.`,
    );
}

// Prevent unhandled rejections from crashing the server (e.g. decryption failures
// in watcher). Installed before plugins load, so a rejection in a plugin's
// background code during startup is logged rather than ending the process.
process.on("unhandledRejection", (err) => {
    console.error(`Unhandled rejection: ${describeError(err, debugLogging)}`);
});

if (PLUGINS.kind !== "off") {
    try {
        // No plugins from the /tmp fallback data directory (pluginDirectory refuses it).
        const pluginDir = pluginDirectory(process.env.PLUGIN_DIR, pluginDataDir);
        const loaded = await loadPlugins(pluginDir, PLUGINS, { server, toolNames, vault, searchIndex, vaultName: VAULT_NAME, readOnly: READ_ONLY, writeFolders: WRITE_FOLDERS, vaultPath: VAULT_PATH });
        if (loaded.length === 0) console.log(`Plugins: none found in ${pluginDir}.`);
    } catch (err) {
        console.error(`Plugins: ${(err as Error).message}`);
        process.exit(1);
    }
}

// --- Graceful shutdown ---
async function shutdown() {
    console.log("Shutting down...");
    if (fsWatcher) fsWatcher.close();
    await searchIndex.saveToDisk();
    if (auth) await auth.saveTokens();
    await vault.close();
    process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

// --- Periodic save (every 5 minutes) ---
setInterval(async () => {
    await searchIndex.saveToDisk();
    if (auth) {
        auth.cleanup();
        await auth.saveTokens();
    }
}, 5 * 60 * 1000).unref();

// --- Start server ---
// MCP responses declare charset=utf-8 (#16); see http-charset.ts for why it's done here.
declareUtf8Charset();
// Idle event streams get keep-alive comments (#84); see sse-keepalive.ts for why it's done here.
keepSseStreamsAlive(MCP_SSE_KEEPALIVE_SECONDS * 1000);
server.start({
    transportType: "httpStream",
    httpStream: { port: PORT, endpoint: MCP_ENDPOINT, host: process.env.HOST ?? "0.0.0.0", eventStore: unboundEventStore },
});
// mcp-proxy fires this after attaching the transport and before handling the
// session's first request, so the view is in place before anything is stored.
server.on("connect", ({ session }) => {
    bindSessionEventStore(session.server.transport, unboundEventStore, eventPool.forSession());
});
{
    // Idle sessions are closed only when the timeout is set; sessions whose
    // initialize the transport rejected (no id, never in mcp-proxy's table,
    // so no client can ever DELETE them) are closed in either case.
    const idleMs = MCP_SESSION_IDLE_TIMEOUT_SECONDS > 0 ? MCP_SESSION_IDLE_TIMEOUT_SECONDS * 1000 : Infinity;
    const pendingGraceMs = Math.min(idleMs, 60_000);
    const sessionsWord = (n: number) => `MCP session${n === 1 ? "" : "s"}`;
    const reaper = new SessionReaper({
        idleMs,
        pendingGraceMs,
        // FastMCPSession.sessionId can be unset when connect() ran before the
        // transport assigned the id; the transport has it once initialize succeeded.
        sessions: () => server.sessions.map((s) => ({
            ref: s,
            sessionId: s.sessionId ?? (s.server.transport as { sessionId?: string } | undefined)?.sessionId,
            // Legacy /sse: its POSTs never reach authenticate (no touch), and
            // it closes with its GET response. See isStreamableHttpTransport.
            idleExempt: !isStreamableHttpTransport(s.server.transport),
            close: async () => {
                await s.close();
                // An initialized session leaves FastMCP's list through
                // mcp-proxy's onclose; one without an id never reaches it.
                const i = server.sessions.indexOf(s);
                if (i !== -1) server.sessions.splice(i, 1);
            },
        })),
        onReap: ({ idle, uninitialized }) => {
            if (idle > 0) console.log(`Closed ${idle} ${sessionsWord(idle)} idle for over ${MCP_SESSION_IDLE_TIMEOUT_SECONDS}s (${server.sessions.length} open).`);
            if (uninitialized > 0) console.log(`Closed ${uninitialized} ${sessionsWord(uninitialized)} whose initialize was rejected (${server.sessions.length} open).`);
        },
    });
    if (MCP_SESSION_IDLE_TIMEOUT_SECONDS > 0) sessionReaper = reaper;
    console.log(MCP_SESSION_IDLE_TIMEOUT_SECONDS > 0
        ? `MCP sessions idle for over ${MCP_SESSION_IDLE_TIMEOUT_SECONDS}s are closed (MCP_SESSION_IDLE_TIMEOUT_SECONDS).`
        : "MCP sessions are not closed for being idle (MCP_SESSION_IDLE_TIMEOUT_SECONDS is 0 or unset).");
    setInterval(() => { void reaper.sweep(); }, Math.min(Math.max(Math.floor(pendingGraceMs / 2), 1000), 30_000)).unref();
}
console.log(`obsidian-sync-mcp v${process.env.npm_package_version ?? "unknown"} listening on port ${PORT}`);
