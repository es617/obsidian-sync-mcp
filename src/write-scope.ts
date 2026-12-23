// Folder-scoped write permissions (WRITE_FOLDERS env var).
//
// WRITE_FOLDERS is a comma-separated list of `folder[:permissions]` entries,
// e.g. `MCP,Raw:create,Notes:create+update`. Each write a tool makes is one of
// three actions on a path, checked against the folder that contains it:
//
//   create  a file at a path where none exists (incl. a move destination)
//   update  change an existing file (overwrite, edit)
//   delete  remove a file (incl. a move source)
//
// A folder listed without permissions gets all three. Reads are never
// restricted. When WRITE_FOLDERS is set, paths outside every listed folder are
// read-only; `/` stands for the vault root. The most specific folder wins.

export type WriteAction = "create" | "update" | "delete";
export const WRITE_ACTIONS: readonly WriteAction[] = ["create", "update", "delete"];

export interface WriteRule {
    /** Vault-relative folder without leading/trailing slashes; "" is the vault root. */
    folder: string;
    allow: ReadonlySet<WriteAction>;
}

/** Parsed WRITE_FOLDERS, or null when writes are unrestricted. */
export type WriteScope = readonly WriteRule[] | null;

const ALL: ReadonlySet<WriteAction> = new Set(WRITE_ACTIONS);
const NONE: ReadonlySet<WriteAction> = new Set();

/**
 * Parse the WRITE_FOLDERS env var. Unset or empty means unrestricted (null).
 * Throws on an unknown permission or a folder listed twice, so a typo can't
 * silently change what agents may do.
 */
export function parseWriteFolders(raw: string | undefined): WriteScope {
    if (raw === undefined) return null;
    const rules: WriteRule[] = [];
    const seen = new Map<string, string>();
    for (const entry of raw.split(",").map((e) => e.trim()).filter(Boolean)) {
        // Obsidian forbids ':' in file and folder names, so it can't be part of a folder.
        const colon = entry.lastIndexOf(":");
        const rawFolder = colon === -1 ? entry : entry.slice(0, colon);
        const folder = rawFolder.trim().replace(/^\/+|\/+$/g, "");
        if (folder === "" && rawFolder.trim() === "") {
            throw new Error(`WRITE_FOLDERS: '${entry}' has no folder. Use '/' for the vault root.`);
        }
        const shape = folderShapeProblem(folder);
        if (shape) throw new Error(`WRITE_FOLDERS: '${entry}' ${shape}.`);
        let allow = ALL;
        if (colon !== -1) {
            const perms = entry.slice(colon + 1).split("+").map((p) => p.trim());
            for (const p of perms) {
                if (!(WRITE_ACTIONS as readonly string[]).includes(p)) {
                    throw new Error(
                        `WRITE_FOLDERS: unknown permission '${p}' in '${entry}'. ` +
                        `Use ${WRITE_ACTIONS.join(", ")}, joined with '+' (e.g. '${rawFolder.trim()}:create+update').`,
                    );
                }
            }
            allow = new Set(perms as WriteAction[]);
        }
        // Case variants name one folder on LiveSync, macOS and Windows, so they count as duplicates.
        const key = fold(folder);
        const earlier = seen.get(key);
        if (earlier !== undefined) {
            const why = earlier === folder ? "" : ` (also as '${earlier}'; folder names are compared ignoring case)`;
            throw new Error(`WRITE_FOLDERS: '${folder || "/"}' is listed more than once${why}.`);
        }
        seen.set(key, folder);
        rules.push({ folder, allow });
    }
    return rules.length > 0 ? rules : null;
}

/** Why a configured folder can never match a path, or null when it's fine. */
function folderShapeProblem(folder: string): string | null {
    if (folder.includes("\\")) return "uses a backslash; separate folders with '/'";
    const segments = folder === "" ? [] : folder.split("/");
    if (segments.some((s) => s === "" || s === "." || s === "..")) return "has an empty, '.' or '..' folder segment";
    return null;
}

/**
 * Spell a path the way the backends resolve it, or null for traversal.
 *
 * The backends refuse a backslash in a note or attachment path (note-path.ts),
 * so a path with one never reaches a write. Reading '\' as '/' here is kept as
 * a conservative second line: if one ever got through, it would be judged by
 * the folder it names on Windows, not by the root rule.
 */
function normalizePath(path: string): string | null {
    const normalized = path.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^\//, "");
    // Backends reject traversal too; deny here so the scope check can't be reasoned around.
    const segments = normalized.split("/");
    if (segments.includes("..")) return null;
    return segments.filter((s) => s !== ".").join("/");
}

function contains(folder: string, path: string): boolean {
    return folder === "" || path.startsWith(folder + "/");
}

function mostSpecific(rules: readonly WriteRule[], path: string, key: (s: string) => string): WriteRule | null {
    const p = key(path);
    let best: WriteRule | null = null;
    for (const rule of rules) {
        if (contains(key(rule.folder), p) && (!best || rule.folder.length > best.folder.length)) best = rule;
    }
    return best;
}

/**
 * Fold a path the way case-insensitive targets compare it: NFC, then case
 * (lower-upper-lower, so pairs like 'ſ'/'s' and 'ẞ'/'ß' meet: 'ẞ' has no
 * upper case of its own, so upper-then-lower alone keeps it apart from 'ß'),
 * and without the trailing dots and spaces Windows strips from each name.
 */
function fold(s: string): string {
    return s
        .normalize("NFC")
        .toLowerCase()
        .toUpperCase()
        .toLowerCase()
        .split("/")
        .map((seg) => seg.replace(/[. ]+$/, ""))
        .join("/");
}

/**
 * The rule that governs `path` and what it allows there.
 *
 * Matching is case-sensitive, but LiveSync vaults and macOS/Windows file
 * systems are not: "raw/a.md" can name the file "Raw/a.md". So the rule is
 * looked up both exactly and case-folded, and only the actions both allow are
 * granted. Otherwise `/,Raw:create` would let "raw/a.md" overwrite Raw/a.md.
 */
function resolve(path: string, scope: WriteScope): { allow: ReadonlySet<WriteAction>; rules: WriteRule[] } {
    if (scope === null) return { allow: ALL, rules: [] };
    const normalized = normalizePath(path);
    if (normalized === null) return { allow: NONE, rules: [] };
    const exact = mostSpecific(scope, normalized, (s) => s);
    const folded = mostSpecific(scope, normalized, fold);
    // Folded matching is looser, so it finds a rule whenever exact matching does.
    if (!folded) return { allow: NONE, rules: [] };
    if (!exact) return { allow: NONE, rules: [folded] };
    if (exact === folded) return { allow: exact.allow, rules: [exact] };
    const allow = new Set([...exact.allow].filter((a) => folded.allow.has(a)));
    // Most specific first, so a refusal names the narrower folder when both withhold an action.
    return { allow, rules: folded.folder.length > exact.folder.length ? [folded, exact] : [exact, folded] };
}

/** The write actions allowed on `path`. */
export function allowedActions(path: string, scope: WriteScope): ReadonlySet<WriteAction> {
    return resolve(path, scope).allow;
}

/**
 * Startup warnings for configs that parse but are probably not what was meant,
 * e.g. "Raw:create,update" (a comma where '+' was intended) grants full access
 * to a folder named "update".
 */
export function writeScopeWarnings(scope: WriteScope): string[] {
    if (scope === null) return [];
    return scope
        .filter((r) => r.allow.size === ALL.size && (WRITE_ACTIONS as readonly string[]).includes(r.folder))
        .map((r) => `WRITE_FOLDERS: '${r.folder}' is read as a fully writable folder named '${r.folder}/'. To combine permissions, join them with '+' (e.g. 'Raw:create+${r.folder}').`);
}

const folderLabel = (folder: string) => (folder === "" ? "/" : folder + "/");

/** e.g. "MCP/, Inbox/, Raw/ (create only)". */
export function describeFolders(scope: readonly WriteRule[]): string {
    return scope
        .map((r) => {
            const label = folderLabel(r.folder);
            if (r.allow.size === ALL.size) return label;
            return `${label} (${WRITE_ACTIONS.filter((a) => r.allow.has(a)).join("+")} only)`;
        })
        .join(", ");
}

/** Sentence appended to write tool descriptions; empty when writes are unrestricted. */
export function describeWriteScope(scope: WriteScope): string {
    if (scope === null) return "";
    const limited = scope.some((r) => r.allow.size < ALL.size);
    const legend = limited
        ? " create = add new files, update = change existing files, delete = delete or move files away; the most specific folder applies."
        : "";
    return ` Writes are only allowed inside: ${describeFolders(scope)}.${legend}`;
}

const VERB: Record<WriteAction, string> = { create: "created", update: "changed", delete: "deleted or moved" };

/**
 * Refusal message when `action` on `path` is not allowed, or null when it is.
 * Call this before looking at whether the file exists, so a refusal reads the
 * same either way.
 */
export function checkWrite(path: string, action: WriteAction, scope: WriteScope): string | null {
    const { allow, rules } = resolve(path, scope);
    if (allow.has(action)) return null;
    // Name the rule that withholds the action (with case variants, possibly the folded one).
    const rule = rules.find((r) => !r.allow.has(action));
    if (!rule) {
        return `Write access denied: '${path}' is outside the writable folders (${describeFolders(scope ?? [])}).`;
    }
    const allowed = WRITE_ACTIONS.filter((a) => rule.allow.has(a)).join("+");
    return `Write access denied: ${folderLabel(rule.folder)} allows only ${allowed}, so '${path}' can't be ${VERB[action]}.`;
}
