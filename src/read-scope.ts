// Folder-scoped read access (READ_FOLDERS env var).
//
// READ_FOLDERS is a comma-separated list of `folder[:none]` entries, matched
// like WRITE_FOLDERS (write-scope.ts): `Homelab,Projects` shows only those two
// folders, `/,Private:none` everything but Private. The most specific folder
// wins and `/` stands for the vault root.
//
// A path that isn't readable is hidden: to a client it doesn't exist. Three
// places enforce that, so no tool has to remember to:
//   - readScopedVault (vault-readscope.ts) answers every backend read of a
//     hidden path as "not found" and refuses every write;
//   - SearchIndex never takes a hidden path in, neither from the vault nor from
//     its persisted file, so listings, tags, counts, backlinks and search are
//     built from visible files only;
//   - applyReadScope folds the hidden folders into the write rules, so write
//     tools refuse before looking whether the file exists.

import { governingRules, NO_ACCESS, parseFolderEntries, allowedActions, type WriteRule, type WriteScope } from "./write-scope.js";

export interface ReadRule {
    /** Vault-relative folder without leading/trailing slashes; "" is the vault root. */
    folder: string;
    visible: boolean;
}

/** Parsed READ_FOLDERS, or null when the whole vault is readable. */
export type ReadScope = readonly ReadRule[] | null;

/**
 * Parse the READ_FOLDERS env var. Unset or empty means unrestricted (null).
 * Throws on anything that can't be meant: an unknown permission, a folder
 * listed twice, or a list that leaves nothing visible.
 */
export function parseReadFolders(raw: string | undefined): ReadScope {
    if (raw === undefined || raw.trim() === "") return null;
    const rules = parseFolderEntries("READ_FOLDERS", raw, ({ perms, entry, rawFolder }) => {
        if (perms === null || (perms.length === 1 && perms[0] === NO_ACCESS)) return;
        const unknown = perms.find((p) => p !== NO_ACCESS) ?? perms.join("+");
        throw new Error(
            `READ_FOLDERS: unknown permission '${unknown}' in '${entry}'. ` +
            `List the folder alone to make it readable ('${rawFolder}') or with '${NO_ACCESS}' to hide it ('${rawFolder}:${NO_ACCESS}').`,
        );
    }).map(({ folder, perms }) => ({ folder, visible: perms === null }));
    // Unlike WRITE_FOLDERS, a list without entries is refused: reading "," as "no limit" would show everything.
    if (rules.length === 0) throw new Error("READ_FOLDERS lists no folder. Unset it to make the whole vault readable.");
    if (!rules.some((r) => r.visible)) {
        throw new Error(`READ_FOLDERS hides the whole vault: it has only '${NO_ACCESS}' entries. To show everything else, add '/' (e.g. '/,${rules[0].folder || "Private"}:${NO_ACCESS}').`);
    }
    return rules;
}

/**
 * Whether `path` is visible. As for writes, the rule is looked up as spelled
 * and ignoring case, and both must agree, so "private/a.md" can't reach
 * Private/a.md. Anything but a string is hidden: a plugin could pass an object
 * that reads differently on each access.
 */
export function isReadable(path: string, scope: ReadScope): boolean {
    if (scope === null) return true;
    if (typeof path !== "string") return false;
    const rules = governingRules(path, scope);
    return !!rules?.exact?.visible && !!rules.folded?.visible;
}

/** A stand-in for any file directly in `folder`. */
const fileIn = (folder: string) => (folder === "" ? "x" : `${folder}/x`);

/**
 * WRITE_FOLDERS as limited by READ_FOLDERS: what is hidden is never writable,
 * also when WRITE_FOLDERS is unset. The result has a rule for every folder
 * either variable names (and the root), so the most specific one carries both
 * answers. Throws when a WRITE_FOLDERS entry can never apply because
 * everything in it is hidden.
 */
export function applyReadScope(write: WriteScope, read: ReadScope): WriteScope {
    if (read === null) return write;
    for (const rule of write ?? []) {
        if (rule.allow.size === 0 || isReadable(fileIn(rule.folder), read)) continue;
        // Partly readable, e.g. WRITE_FOLDERS=/ with READ_FOLDERS=Homelab. Spelled alike: a case variant never matches.
        if (read.some((r) => r.visible && (rule.folder === "" || r.folder.startsWith(rule.folder + "/")))) continue;
        throw new Error(`WRITE_FOLDERS: '${rule.folder || "/"}' is writable but hidden by READ_FOLDERS. Agents can only write where they can read; spell the folder the same way in both.`);
    }
    const folders = new Set(["", ...read.map((r) => r.folder), ...(write ?? []).map((r) => r.folder)]);
    return [...folders].map((folder): WriteRule => {
        const file = fileIn(folder);
        if (!isReadable(file, read)) return { folder, allow: new Set(), hidden: true };
        return { folder, allow: allowedActions(file, write) };
    });
}

/** Startup warnings for lists that parse but are probably not what was meant. */
export function readScopeWarnings(scope: ReadScope): string[] {
    return (scope ?? [])
        .filter((r) => r.visible && r.folder.toLowerCase() === NO_ACCESS)
        .map((r) => `READ_FOLDERS: '${r.folder}' is read as a readable folder named '${r.folder}/'. To hide a folder, write '<folder>:${NO_ACCESS}'.`);
}

/** For the server log only: it names hidden folders. */
export function describeReadScope(scope: readonly ReadRule[]): string {
    const names = (visible: boolean) => scope.filter((r) => r.visible === visible).map((r) => (r.folder === "" ? "/" : `${r.folder}/`)).join(", ");
    const hidden = names(false);
    return `reads restricted to ${names(true)}${hidden ? `, except ${hidden}` : ""}`;
}
