/**
 * Plugins: extra tools loaded at startup from the plugin directory, off unless
 * PLUGINS is set (see parsePluginPolicy).
 *
 * The directory is PLUGIN_DIR, else `plugins/` in DATA_DIR, never inside
 * VAULT_PATH and never the /tmp fallback data directory. A plugin is a
 * `.js` or `.mjs` file directly in it, not starting with a dot (a symlink to a file counts, as a
 * Kubernetes ConfigMap volume presents its keys); its name is the file name
 * without the extension. PLUGINS=a,b loads only those names, PLUGINS=all
 * every plugin in the directory. A file that isn't selected is never read,
 * stat'ed or imported. Selected plugins are imported in name order, and each
 * default export is called once with a frozen PluginContext of its own. A
 * plugin adds tools with `ctx.addTool` (same shape as a built-in FastMCP
 * tool) during setup only, never under a built-in tool's name, and reaches
 * the vault only through `ctx.vault`, whose writes go through the built-in
 * tools' own write paths in tools.ts (READ_ONLY, READ_FOLDERS, WRITE_FOLDERS with its
 * create / update / delete permissions, the same answers, the search index
 * kept current).
 *
 * Trust: a plugin runs in this process with this process's rights. The
 * context gives it no way around the checks above, but nothing stops a
 * plugin's own code from importing anything it likes; enable only plugins
 * you would run as the server itself. Startup fails on a name in PLUGINS with
 * no plugin file, and on a selected plugin that does not load, does not
 * export a function, throws, or adds a tool whose name is taken, so a broken
 * plugin is never half-loaded and a misspelt name never goes unnoticed.
 */
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";
import { z } from "zod";
import type { NoteInfo, VaultBackend } from "./vault-backend.js";
import type { SearchIndex } from "./search.js";
import type { WriteScope } from "./write-scope.js";
import { deleteNoteChecked, editNoteChecked, moveNoteChecked, writeNoteChecked } from "./tools.js";
import { READ_ONLY_MESSAGE } from "./vault-readonly.js";
import { BACKSLASH_FOLDER_MESSAGE } from "./note-path.js";

/** A write a plugin asked for was refused; the message is meant for the agent. */
export class PluginWriteError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "PluginWriteError";
    }
}

export interface PluginVault {
    readNote(path: string): Promise<string | null>;
    getMetadata(path: string): Promise<NoteInfo | null>;
    listNotes(folder?: string): Promise<string[]>;
    /** Create or replace a note, as write_note does; `createOnly` never replaces. */
    writeNote(path: string, content: string, options?: { createOnly?: boolean }): Promise<void>;
    /**
     * Change a note's text as edit_note does; returns the note's new text. `apply`
     * must return a string and may run more than once (CouchDB retries), so it
     * must have no side effects. In CouchDB mode edits queued on one note are
     * written together, so the text `apply` gets can already hold other
     * callers' edits, and so can the text returned. In local mode edits of one
     * note take turns.
     */
    editNote(path: string, apply: (content: string) => string): Promise<string>;
    deleteNote(path: string): Promise<void>;
    /** Never replaces a note at `to`. */
    moveNote(from: string, to: string): Promise<void>;
}

export interface PluginTool {
    name: string;
    description?: string;
    /** Must list as a JSON Schema with `type: "object"`: `ctx.z.object({...})`. */
    parameters: z.ZodType;
    /** Same rule as `parameters`, when given. */
    outputSchema?: z.ZodType;
    annotations?: { title?: string; readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
    execute: (args: any, ctx: any) => Promise<unknown>;
}

/** Frozen; each plugin gets its own, with its own frozen `vault`. */
export interface PluginContext {
    readonly vaultName: string;
    readonly readOnly: boolean;
    /** The zod the server uses, for tool parameters. */
    readonly z: typeof z;
    readonly vault: PluginVault;
    /** Works only during setup (until the default export returns or its promise settles); later calls throw. */
    addTool(tool: PluginTool): void;
    log(message: string): void;
}

export type Plugin = (ctx: PluginContext) => void | Promise<void>;

const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * Every tool the server can register, whatever READ_ONLY or
 * ATTACHMENTS_ENABLED say: a plugin can't take one that is switched off
 * either. plugins.test.ts checks this against what the server registers.
 */
export const BUILT_IN_TOOL_NAMES: ReadonlySet<string> = new Set([
    "read_note", "write_note", "edit_note", "delete_note", "move_note", "get_note_metadata",
    "list_notes", "search_notes", "list_folders", "list_tags",
    "get_attachment_metadata", "list_attachments", "create_attachment_upload", "write_attachment", "delete_attachment", "move_attachment",
]);

/** A readable message for anything thrown, not only an Error. */
export function describeThrown(err: unknown): string {
    if (err instanceof Error) return err.message;
    if (typeof err === "string") return err;
    return inspect(err, { depth: 2, breakLength: Infinity });
}

/** What a value is, for a refusal message. */
function kindOf(value: unknown): string {
    if (value === null) return "null";
    if (value === undefined) return "undefined";
    if (value instanceof String) return "a String object";
    if (typeof (value as { then?: unknown }).then === "function") return "a Promise";
    if (Array.isArray(value)) return "an array";
    const type = typeof value;
    return type === "object" ? "an object" : `a ${type}`;
}

interface ToolServer {
    addTool(tool: any): void;
}

const isObject = (v: unknown) => v !== null && (typeof v === "object" || typeof v === "function");
/**
 * What an MCP client accepts in a tools/list entry, for the fields fastmcp
 * puts there from a tool (description, annotations, inputSchema,
 * outputSchema, _meta): copied from ToolSchema in @modelcontextprotocol/sdk,
 * which clients parse the whole list with, so one bad tool fails the list for
 * every tool. A tool is checked against it in addTool, before it is
 * registered.
 */
const LISTED_SCHEMA = z.looseObject({
    type: z.literal("object"),
    properties: z.record(z.string(), z.custom<object>(isObject, "expected an object")).optional(),
    required: z.array(z.string()).optional(),
});
const LISTED_FIELDS = z.object({
    description: z.string().optional(),
    annotations: z.looseObject({
        title: z.string().optional(),
        readOnlyHint: z.boolean().optional(),
        destructiveHint: z.boolean().optional(),
        idempotentHint: z.boolean().optional(),
        openWorldHint: z.boolean().optional(),
    }).optional(),
    _meta: z.record(z.string(), z.unknown()).optional(),
});

/** The first problem zod found, as `field: message`. */
function firstIssue(error: z.ZodError, prefix: string): string {
    const issue = error.issues[0];
    const path = [prefix, ...issue.path.map(String)].filter(Boolean).join(".");
    return `${path}: ${issue.message}`;
}

/**
 * The JSON Schema tools/list will show for `schema`, computed now so a schema
 * that can't be listed stops startup instead of failing tools/list. fastmcp
 * converts with xsschema's toJsonSchema, which for a Standard JSON Schema
 * (every ctx.z schema) is exactly this call. Other schemas (a plugin's own
 * zod 3, say) take xsschema's asynchronous per-library path, which addTool,
 * being synchronous, can't run, so they are refused. Throws a message for
 * the plugin author.
 */
function listedJsonSchema(schema: unknown, label: string): Record<string, unknown> {
    const std = (schema as { "~standard"?: { validate?: unknown; jsonSchema?: { input?: unknown } } } | null | undefined)?.["~standard"];
    if (typeof std?.validate !== "function") throw new Error(`${label} must be a schema such as ctx.z.object({...}).`);
    const input = std.jsonSchema?.input;
    if (typeof input !== "function") throw new Error(`${label} must be built with ctx.z: this schema can't be converted to JSON Schema.`);
    let json: unknown;
    try {
        json = input.call(std.jsonSchema, { target: "draft-07" });
    } catch (err) {
        throw new Error(`${label} can't be listed as JSON Schema (${describeThrown(err)}); use types JSON can carry, such as a string instead of ctx.z.date() or ctx.z.bigint().`);
    }
    const listed = LISTED_SCHEMA.safeParse(json);
    if (!listed.success) {
        const type = isObject(json) ? (json as { type?: unknown }).type : undefined;
        const shape = type !== undefined ? `type ${JSON.stringify(type)}` : isObject(json) && "anyOf" in json ? "anyOf (a union)" : "no type";
        const why = type === "object" ? firstIssue(listed.error, "") : `it lists as ${shape}`;
        throw new Error(`${label} must be ctx.z.object({...}) at the top, which MCP clients require (${why}).`);
    }
    return listed.data;
}

/**
 * The fields a plugin tool may have: what fastmcp lists or uses to run a
 * tool. Others are refused rather than passed on (canAccess, for one, runs
 * when every session starts, so a bad one fails every client's connect).
 */
const TOOL_FIELDS = ["name", "description", "parameters", "outputSchema", "annotations", "_meta", "timeoutMs", "execute"] as const;

/** Record every tool name registered from now on, so plugins can't shadow one. */
export function trackToolNames(server: ToolServer): Set<string> {
    const names = new Set<string>();
    const add = server.addTool.bind(server);
    server.addTool = (tool: any) => {
        names.add(tool.name);
        return add(tool);
    };
    return names;
}

/**
 * The vault as a plugin sees it, frozen: every write goes through the
 * built-in tools' write paths (tools.ts), so it passes the same checks and is
 * refused with the same answer. Values that aren't strings are refused first:
 * the folder check would call a String subclass's own methods, and a note
 * can't be saved as "undefined".
 */
export function guardedVault(vault: VaultBackend, searchIndex: SearchIndex, writeFolders: WriteScope, readOnly: boolean): PluginVault {
    const refuse = (message: string | null) => {
        if (message !== null) throw new PluginWriteError(message);
    };
    const text = (method: string, field: string, value: unknown) => {
        if (typeof value !== "string") refuse(`${method}: ${field} must be a string, got ${kindOf(value)}. Nothing was written.`);
    };
    const writable = () => refuse(readOnly ? READ_ONLY_MESSAGE : null);
    return Object.freeze<PluginVault>({
        readNote: (path) => vault.readNote(path),
        getMetadata: (path) => vault.getMetadata(path),
        async listNotes(folder) {
            if (folder !== undefined && typeof folder !== "string") refuse(`listNotes: folder must be a string, got ${kindOf(folder)}.`);
            // As list_notes answers; the backend would list nothing.
            if (folder?.includes("\\")) refuse(BACKSLASH_FOLDER_MESSAGE);
            return vault.listNotes(folder);
        },
        async writeNote(path, content, options) {
            text("writeNote", "path", path);
            text("writeNote", "content", content);
            const createOnly = options?.createOnly ?? false;
            if (typeof createOnly !== "boolean") refuse(`writeNote: createOnly must be true or false, got ${kindOf(createOnly)}. Nothing was written.`);
            writable();
            refuse(await writeNoteChecked(vault, searchIndex, writeFolders, path, content, createOnly));
        },
        async editNote(path, apply) {
            text("editNote", "path", path);
            if (typeof apply !== "function") refuse(`editNote: the callback must be a function, got ${kindOf(apply)}. Nothing was written.`);
            writable();
            const checked = (current: string) => {
                const next: unknown = apply(current);
                if (typeof next !== "string") {
                    const hint = kindOf(next) === "a Promise" ? " (the callback must not be async)" : "";
                    refuse(`editNote: the callback must return the new text as a string, got ${kindOf(next)}${hint}. Nothing was written.`);
                }
                return next as string;
            };
            const result = await editNoteChecked(vault, searchIndex, writeFolders, path, checked);
            if ("refused" in result) refuse(result.refused);
            return (result as { content: string }).content;
        },
        async deleteNote(path) {
            text("deleteNote", "path", path);
            writable();
            refuse(await deleteNoteChecked(vault, searchIndex, writeFolders, path));
        },
        async moveNote(from, to) {
            text("moveNote", "from", from);
            text("moveNote", "to", to);
            writable();
            refuse(await moveNoteChecked(vault, searchIndex, writeFolders, from, to));
        },
    });
}

/** Which plugins to load, from PLUGINS. */
export type PluginPolicy = { kind: "off" } | { kind: "all" } | { kind: "names"; names: string[] };

/** A plugin's name: its file name without `.js` / `.mjs`. */
const PLUGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const PLUGIN_FILE = /\.m?js$/;

/**
 * Parse PLUGINS: unset or empty (also after trimming every entry) = off,
 * `all` = every plugin in the directory, otherwise a comma-separated list of
 * plugin names. Throws on a name that can't be a plugin file and on `all`
 * mixed with names.
 */
export function parsePluginPolicy(raw: string | undefined): PluginPolicy {
    const names = [...new Set((raw ?? "").split(",").map((n) => n.trim()).filter(Boolean))];
    if (names.length === 0) return { kind: "off" };
    if (names.includes("all")) {
        if (names.length > 1) throw new Error(`PLUGINS: "all" can't be combined with plugin names (got ${JSON.stringify(raw)}).`);
        return { kind: "all" };
    }
    for (const name of names) {
        if (/\.m?js$/i.test(name)) {
            throw new Error(`PLUGINS: ${JSON.stringify(name)} is a file name; list the plugin as ${name.replace(/\.m?js$/i, "")} (without .js or .mjs).`);
        }
        if (name.toLowerCase() === "all") throw new Error(`PLUGINS: ${JSON.stringify(name)} is reserved; write all, in lower case and alone, to load every plugin.`);
        if (!PLUGIN_NAME.test(name)) throw new Error(`PLUGINS: ${JSON.stringify(name)} is not a plugin name (the file name without .js or .mjs).`);
    }
    return { kind: "names", names };
}

/**
 * The plugin directory: PLUGIN_DIR when set, else `plugins` in the data
 * directory. `dataDir` is null when the server's data directory is only the
 * /tmp fallback (no DATA_DIR, HOME or USERPROFILE): any local user can create
 * files there, so plugins then need PLUGIN_DIR.
 */
export function pluginDirectory(pluginDirEnv: string | undefined, dataDir: string | null): string {
    const explicit = pluginDirEnv?.trim();
    if (explicit) return resolve(explicit);
    if (dataDir === null) {
        throw new Error("DATA_DIR, HOME and USERPROFILE are unset or empty, so the data directory falls back to /tmp, where any local user can add files; set PLUGIN_DIR (or DATA_DIR) to load plugins.");
    }
    return resolve(join(dataDir, "plugins"));
}

/** realpath, or the resolved path when it doesn't exist (yet). */
async function realOrResolved(path: string): Promise<string> {
    try {
        return await realpath(path);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return resolve(path);
        throw err;
    }
}

/** Whether `path` is `parent` or below it (by path segments, so /vault-plugins is not inside /vault). */
function isInside(path: string, parent: string): boolean {
    const rel = relative(parent, path);
    return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

/** A plugin whose import or setup takes longer stops startup instead of hanging it. */
export const PLUGIN_SETUP_TIMEOUT_MS = 30_000;

class DeadlineError extends Error {}

/** `promise`, or a DeadlineError after `ms`; the timer is cleared either way. */
async function withDeadline<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DeadlineError(`${what} within ${ms / 1000} s; start long-running work without awaiting it.`)), ms);
    });
    try {
        return await Promise.race([promise, deadline]);
    } finally {
        clearTimeout(timer);
    }
}

export interface LoadOptions {
    server: ToolServer;
    toolNames: Set<string>;
    vault: VaultBackend;
    searchIndex: SearchIndex;
    vaultName: string;
    readOnly: boolean;
    writeFolders: WriteScope;
    /** Local mode: the vault directory, which must not hold the plugin directory or any plugin's code. Unset or empty: none. */
    vaultPath?: string;
    /** How long a plugin's import and its setup may each take; default PLUGIN_SETUP_TIMEOUT_MS. */
    setupTimeoutMs?: number;
}

/**
 * The files PLUGINS selects in `root`, as [name, file] in name order. Only
 * entries whose name is selected are looked at further, so an unselected file
 * (even a broken symlink) can't affect startup.
 */
async function selectPlugins(root: string, policy: Exclude<PluginPolicy, { kind: "off" }>): Promise<Array<[string, string]>> {
    let entries: import("node:fs").Dirent[];
    try {
        entries = await readdir(root, { withFileTypes: true });
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        if (policy.kind === "all") return [];
        throw new Error(`PLUGINS lists ${policy.names.join(", ")}, but the plugin directory ${root} does not exist.`);
    }
    const wanted = policy.kind === "names" ? new Set(policy.names) : null;
    const found = new Map<string, string>();
    for (const e of entries) {
        // Dot-files are never plugins: macOS `._x.mjs`, editor locks, a ConfigMap's `..data`.
        if (e.name.startsWith(".") || !PLUGIN_FILE.test(e.name)) continue;
        const name = basename(e.name, extname(e.name));
        if (wanted && !wanted.has(name)) continue;
        let isFile = e.isFile();
        if (e.isSymbolicLink()) {
            // A Kubernetes ConfigMap volume presents every key as a symlink.
            const target = await stat(join(root, e.name)).catch(() => null);
            if (!target) throw new Error(`plugin ${e.name} is a symlink to nothing.`);
            isFile = target.isFile();
        }
        if (!isFile) continue;
        if (name.toLowerCase() === "all") throw new Error(`plugin ${e.name}: "all" is reserved in PLUGINS; rename the file.`);
        if (!PLUGIN_NAME.test(name)) throw new Error(`plugin ${e.name}: the name ${JSON.stringify(name)} can't be listed in PLUGINS; rename the file.`);
        const other = found.get(name);
        if (other) throw new Error(`plugin ${name} is both ${other} and ${e.name}; keep one.`);
        found.set(name, e.name);
    }
    if (policy.kind === "names") {
        const missing = policy.names.filter((n) => !found.has(n));
        if (missing.length) throw new Error(`PLUGINS lists ${missing.join(", ")}, but ${root} has no ${missing.map((n) => `${n}.js or ${n}.mjs`).join(", ")}.`);
    }
    return [...found].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Load the plugins `policy` selects from `dir`; with the policy off, nothing
 * is read. Throws, naming the plugin, on the first one that fails, and before
 * any plugin runs when the directory or a plugin's resolved file is inside
 * `vaultPath` (synced devices and agents can write there). Imports each
 * plugin from the file its symlinks resolve to, logs it as
 * `name (file -> resolved file)`, and returns the names loaded.
 */
export async function loadPlugins(dir: string, policy: PluginPolicy, options: LoadOptions): Promise<string[]> {
    if (policy.kind === "off") return [];
    const root = resolve(dir);
    // An empty VAULT_PATH is no vault, as in main.ts (CouchDB mode), not the working directory.
    const vaultRoot = options.vaultPath ? await realOrResolved(options.vaultPath) : null;
    if (vaultRoot !== null && (isInside(await realOrResolved(root), vaultRoot) || isInside(root, resolve(options.vaultPath!)))) {
        throw new Error(`the plugin directory ${root} is inside VAULT_PATH (${vaultRoot}), where synced devices and agents can write; move it out of the vault.`);
    }
    const selected: Array<{ name: string; file: string; target: string }> = [];
    for (const [name, file] of await selectPlugins(root, policy)) {
        const target = await realpath(join(root, file));
        if (vaultRoot !== null && isInside(target, vaultRoot)) {
            throw new Error(`plugin ${file} resolves to ${target}, inside VAULT_PATH, where synced devices and agents can write; move it out of the vault.`);
        }
        selected.push({ name, file, target });
    }
    for (const { name, file, target } of selected) {
        // Each plugin gets its own vault object, so one can't change what another calls.
        const vault = guardedVault(options.vault, options.searchIndex, options.writeFolders, options.readOnly);
        // The deadline can't interrupt a synchronous loop; this line says which plugin it is in.
        console.log(`Plugin loading: ${name} (${file} -> ${target})`);
        await loadPlugin(target, vault, options, file);
        console.log(`Plugin loaded: ${name} (${file} -> ${target})`);
    }
    return selected.map(({ name }) => name);
}

/**
 * Import one plugin file and run its setup. Throws, naming `file` (default:
 * the file name of `path`), when it fails.
 */
export async function loadPlugin(path: string, vault: PluginVault, options: LoadOptions, file = basename(path)): Promise<void> {
    const where = `plugin ${file}`;
    const timeoutMs = options.setupTimeoutMs ?? PLUGIN_SETUP_TIMEOUT_MS;
    let plugin: unknown;
    try {
        plugin = (await withDeadline(import(pathToFileURL(path).href), timeoutMs, `${where} didn't finish loading`)).default;
    } catch (err) {
        if (err instanceof DeadlineError) throw err;
        throw new Error(`${where} failed to load: ${describeThrown(err)}`);
    }
    if (typeof plugin !== "function") throw new Error(`${where} has no default export function.`);
    let sealed = false;
    const ctx: PluginContext = Object.freeze<PluginContext>({
        vaultName: options.vaultName,
        readOnly: options.readOnly,
        z,
        vault,
        log: (message) => console.log(`[${file}] ${message}`),
        addTool: (tool) => {
            if (sealed) throw new Error(`${where}: addTool works only during setup; add every tool before the default export returns.`);
            if (tool === null || typeof tool !== "object") throw new Error(`${where}: addTool needs a tool object, got ${kindOf(tool)}.`);
            // Every field is read once, here: a getter can't pass the checks
            // with one value and register another.
            const t: PluginTool = { ...tool };
            const { name, execute, parameters } = t;
            if (typeof name !== "string" || !TOOL_NAME.test(name)) {
                throw new Error(`${where}: tool name must match ${TOOL_NAME}, got ${JSON.stringify(name)}.`);
            }
            if (BUILT_IN_TOOL_NAMES.has(name)) throw new Error(`${where}: ${name} is the name of a built-in tool; plugins can't use it, even when that tool is turned off.`);
            if (options.toolNames.has(name)) throw new Error(`${where}: a tool named ${name} already exists.`);
            // fastmcp turns parameters into JSON Schema only when a client lists
            // tools, so a plain object ({ path: z.string() }, {}) would load and
            // then break tools/list for every tool. Require a Standard Schema.
            const std = (parameters as { "~standard"?: { validate?: unknown } } | null | undefined)?.["~standard"];
            if (typeof execute !== "function" || typeof std?.validate !== "function") {
                throw new Error(`${where}: tool ${name} needs parameters (a schema such as ctx.z.object({...})) and execute.`);
            }
            // ...and a schema it can't list as an object (ctx.z.string(), a
            // union, ctx.z.date()) or any other field a client refuses breaks
            // it just the same, so check what tools/list will show now.
            const extra = Object.keys(t).filter((k) => !(TOOL_FIELDS as readonly string[]).includes(k));
            if (extra.length > 0) throw new Error(`${where}: tool ${name} has fields a plugin tool can't set: ${extra.join(", ")} (it takes ${TOOL_FIELDS.join(", ")}).`);
            const { description, outputSchema, annotations, _meta, timeoutMs: toolTimeoutMs } = t as PluginTool & { _meta?: unknown; timeoutMs?: unknown };
            if (toolTimeoutMs !== undefined && !(typeof toolTimeoutMs === "number" && Number.isFinite(toolTimeoutMs) && toolTimeoutMs > 0)) {
                throw new Error(`${where}: tool ${name}'s timeoutMs must be a positive number of milliseconds, got ${kindOf(toolTimeoutMs)}.`);
            }
            const inputSchema = listedJsonSchema(parameters, `${where}: tool ${name}'s parameters`);
            const outputJson = outputSchema !== undefined ? listedJsonSchema(outputSchema, `${where}: tool ${name}'s outputSchema`) : undefined;
            const fields = LISTED_FIELDS.safeParse({ description, annotations, _meta });
            if (!fields.success) throw new Error(`${where}: tool ${name} can't be listed by MCP clients (${firstIssue(fields.error, "")}).`);
            try {
                // The entry tools/list will send, which must survive JSON (a 1n in _meta wouldn't).
                JSON.stringify({ name, description, annotations, inputSchema, outputSchema: outputJson, _meta });
            } catch (err) {
                throw new Error(`${where}: tool ${name} can't be listed by MCP clients (${describeThrown(err)}).`);
            }
            const listed: Record<string, unknown> = { description, outputSchema, annotations, _meta, timeoutMs: toolTimeoutMs };
            for (const key of Object.keys(listed)) if (listed[key] === undefined) delete listed[key];
            options.server.addTool({
                ...listed,
                name,
                parameters,
                // A refused write is an answer for the agent, not a server error.
                execute: async (args: unknown, c: unknown) => {
                    try {
                        return await execute(args, c);
                    } catch (err) {
                        if (err instanceof PluginWriteError) return err.message;
                        throw err;
                    }
                },
            });
        },
    });
    try {
        await withDeadline(Promise.resolve((plugin as Plugin)(ctx)), timeoutMs, `${where} didn't finish setup`);
    } catch (err) {
        if (err instanceof DeadlineError) throw err;
        throw new Error(`${where} failed during setup: ${describeThrown(err)}`);
    } finally {
        sealed = true;
    }
}
