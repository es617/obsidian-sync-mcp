import { test } from "node:test";
import assert from "node:assert/strict";
import { parseWriteFolders, allowedActions, checkWrite, describeWriteScope, writeScopeWarnings, type WriteScope } from "./write-scope.js";

/** Allowed actions as a sorted array, for readable assertions. */
const allowed = (path: string, scope: WriteScope) => [...allowedActions(path, scope)].sort();
const ALL = ["create", "delete", "update"];
/** True when every write action is allowed (the old isPathWritable). */
const writable = (path: string, raw: string | null) => allowed(path, raw === null ? null : parseWriteFolders(raw)).length === 3;

test("parseWriteFolders: unset returns null (unrestricted)", () => {
    assert.equal(parseWriteFolders(undefined), null);
});

test("parseWriteFolders: empty or whitespace-only returns null", () => {
    assert.equal(parseWriteFolders(""), null);
    assert.equal(parseWriteFolders("  "), null);
    assert.equal(parseWriteFolders(","), null);
    assert.equal(parseWriteFolders(" , "), null);
});

test("parseWriteFolders: splits, trims, strips slashes; bare folders get every permission", () => {
    const folders = (raw: string) => parseWriteFolders(raw)!.map((r) => r.folder);
    assert.deepEqual(folders("MCP"), ["MCP"]);
    assert.deepEqual(folders("MCP, Inbox"), ["MCP", "Inbox"]);
    assert.deepEqual(folders("/MCP/, Inbox/"), ["MCP", "Inbox"]);
    assert.deepEqual(folders("projects/active"), ["projects/active"]);
    assert.deepEqual([...parseWriteFolders("MCP")![0].allow].sort(), ALL);
});

test("parseWriteFolders: permissions after ':' joined with '+'", () => {
    const [raw, notes] = parseWriteFolders("Raw:create, Notes : create + update")!;
    assert.deepEqual(raw, { folder: "Raw", allow: new Set(["create"]) });
    assert.deepEqual(notes, { folder: "Notes", allow: new Set(["create", "update"]) });
});

test("parseWriteFolders: '/' is the vault root", () => {
    assert.deepEqual(parseWriteFolders("/,Raw:create")!.map((r) => r.folder), ["", "Raw"]);
});

test("parseWriteFolders: rejects unknown permissions, empty folders and duplicates", () => {
    assert.throws(() => parseWriteFolders("Raw:creat"), /unknown permission 'creat' in 'Raw:creat'.*create, update, delete/);
    assert.throws(() => parseWriteFolders("Raw:read"), /unknown permission 'read'/);
    assert.throws(() => parseWriteFolders("Raw:"), /unknown permission ''/);
    assert.throws(() => parseWriteFolders("Raw:create+"), /unknown permission ''/);
    assert.throws(() => parseWriteFolders(":create"), /has no folder/);
    assert.throws(() => parseWriteFolders("MCP,MCP/:create"), /'MCP' is listed more than once/);
    assert.throws(() => parseWriteFolders("/,/"), /'\/' is listed more than once/);
});

test("null scope allows everything", () => {
    assert.deepEqual(allowed("anything/at/all.md", null), ALL);
});

test("allows paths inside a writable folder", () => {
    assert.equal(writable("MCP/note.md", "MCP,Inbox"), true);
    assert.equal(writable("MCP/deep/nested/note.md", "MCP,Inbox"), true);
    assert.equal(writable("Inbox/todo.md", "MCP,Inbox"), true);
});

test("denies paths outside writable folders", () => {
    assert.deepEqual(allowed("daily/2026-07-30.md", parseWriteFolders("MCP")), []);
    assert.deepEqual(allowed("root-note.md", parseWriteFolders("MCP")), []);
});

test("folder-boundary aware — no partial prefix match", () => {
    assert.equal(writable("MCP-private/note.md", "MCP"), false);
    assert.equal(writable("MCPx/note.md", "MCP"), false);
});

test("a root file named like the folder is not inside it", () => {
    assert.equal(writable("MCP", "MCP"), false);
    assert.equal(writable("MCP.md", "MCP"), false);
});

test("a case variant of a listed folder is not writable", () => {
    assert.equal(writable("mcp/note.md", "MCP"), false);
});

test("leading slashes are normalized", () => {
    assert.equal(writable("/MCP/note.md", "MCP"), true);
});

test("traversal segments are denied", () => {
    assert.equal(writable("MCP/../secret.md", "MCP"), false);
    assert.equal(writable("MCP/../../etc/passwd", "MCP"), false);
    assert.equal(writable("../MCP/note.md", "MCP"), false);
    // Windows resolves backslash traversal even after a valid prefix
    assert.equal(writable("MCP/..\\daily\\evil.md", "MCP"), false);
    assert.equal(writable("MCP\\..\\daily\\evil.md", "MCP"), false);
    assert.equal(writable("x/../y.md", "/"), false);
});

test("nested writable folder", () => {
    assert.equal(writable("projects/active/note.md", "projects/active"), true);
    assert.equal(writable("projects/archive/note.md", "projects/active"), false);
    assert.equal(writable("projects/note.md", "projects/active"), false);
});

test("per-folder permissions", () => {
    const scope = parseWriteFolders("MCP,Raw:create,Notes:create+update");
    assert.deepEqual(allowed("MCP/a.md", scope), ALL);
    assert.deepEqual(allowed("Raw/a.md", scope), ["create"]);
    assert.deepEqual(allowed("Notes/a.md", scope), ["create", "update"]);
});

test("the most specific folder wins, in both directions", () => {
    const scope = parseWriteFolders("Raw:create,Raw/scratch,/:create+update");
    assert.deepEqual(allowed("Raw/a.md", scope), ["create"]);
    assert.deepEqual(allowed("Raw/scratch/a.md", scope), ALL);
    assert.deepEqual(allowed("Raw/scratchy/a.md", scope), ["create"], "boundary-aware");
    assert.deepEqual(allowed("root.md", scope), ["create", "update"], "'/' covers root-level files");
    assert.deepEqual(allowed("Other/a.md", scope), ["create", "update"]);
});

test("a case variant can't escape a restricted folder", () => {
    // LiveSync vaults and macOS/Windows file systems treat raw/ and Raw/ as one folder.
    const scope = parseWriteFolders("/,Raw:create");
    assert.deepEqual(allowed("raw/a.md", scope), ["create"]);
    assert.deepEqual(allowed("RAW/sub/a.md", scope), ["create"]);
    assert.deepEqual(allowed("/raw/a.md", scope), ["create"]);
    // Unicode: an NFD-spelled folder name matches its NFC form.
    const accented = parseWriteFolders("/,Café:create");
    assert.deepEqual(allowed("café/a.md", accented), ["create"]);
    // Capital sharp s: LiveSync and APFS treat Straẞe/ and Straße/ as one folder.
    const sharp = parseWriteFolders("/,Straße:create");
    assert.deepEqual(allowed("Straẞe/a.md", sharp), ["create"]);
    assert.deepEqual(allowed("STRASSE/a.md", sharp), ["create"]);
    // Greek letters with two accents: upper-casing ΐ gives Ϊ́ (two code points),
    // which LiveSync and APFS still treat as the same folder.
    const greek = parseWriteFolders("/,\u0390:create,\u03B0:none");
    assert.deepEqual(allowed("\u03AA\u0301/a.md", greek), ["create"]);
    assert.deepEqual(allowed("\u03AB\u0301/a.md", greek), []);
});

test("checkWrite: null when allowed, a reason when not", () => {
    const scope = parseWriteFolders("MCP,Raw:create");
    assert.equal(checkWrite("Raw/a.md", "create", scope), null);
    assert.equal(checkWrite("MCP/a.md", "delete", scope), null);
    assert.equal(
        checkWrite("Raw/a.md", "update", scope),
        "Write access denied: Raw/ allows only create, so 'Raw/a.md' can't be changed.",
    );
    assert.match(checkWrite("Raw/a.md", "delete", scope)!, /can't be deleted or moved\.$/);
    assert.equal(
        checkWrite("daily/a.md", "create", scope),
        "Write access denied: 'daily/a.md' is outside the writable folders (MCP/, Raw/ (create only)).",
    );
    assert.match(checkWrite("MCP/../x.md", "create", scope)!, /outside the writable folders/);
});

test("describeWriteScope: empty when unrestricted; legend only with limited folders", () => {
    assert.equal(describeWriteScope(null), "");
    assert.equal(describeWriteScope(parseWriteFolders("MCP,Inbox")), " Writes are only allowed inside: MCP/, Inbox/.");
    const limited = describeWriteScope(parseWriteFolders("/,Raw:create,Notes:create+update"));
    assert.match(limited, /inside: \/, Raw\/ \(create only\), Notes\/ \(create\+update only\)\./);
    assert.match(limited, /create = add new files, update = change existing files, delete = delete or move files away/);
});

test("parseWriteFolders: root spellings, spaces around ':' and repeated permissions", () => {
    assert.deepEqual(parseWriteFolders("//")!.map((r) => r.folder), [""]);
    assert.deepEqual(parseWriteFolders(" / : create ")!, [{ folder: "", allow: new Set(["create"]) }]);
    assert.deepEqual(parseWriteFolders("Raw:create+create")!, [{ folder: "Raw", allow: new Set(["create"]) }]);
    assert.deepEqual(parseWriteFolders("Raw:delete+create")![0].allow, new Set(["create", "delete"]));
    assert.deepEqual(parseWriteFolders("MCP//")!.map((r) => r.folder), ["MCP"]);
});

test("parseWriteFolders: error messages name the entry and suggest a fix", () => {
    assert.throws(
        () => parseWriteFolders("MCP, Raw:creat"),
        { message: "WRITE_FOLDERS: unknown permission 'creat' in 'Raw:creat'. Use create, update, delete, joined with '+' (e.g. 'Raw:create+update'), or none." },
    );
    assert.throws(() => parseWriteFolders(" :create"), { message: "WRITE_FOLDERS: ':create' has no folder. Use '/' for the vault root." });
    assert.throws(() => parseWriteFolders("/MCP,MCP/"), { message: "WRITE_FOLDERS: 'MCP' is listed more than once." });
    assert.throws(() => parseWriteFolders("/:create,//"), { message: "WRITE_FOLDERS: '/' is listed more than once." });
});

test("delete-only and update-only folders", () => {
    const scope = parseWriteFolders("Trash:delete,Live:update");
    assert.deepEqual(allowed("Trash/a.md", scope), ["delete"]);
    assert.deepEqual(allowed("Live/a.md", scope), ["update"]);
    assert.equal(checkWrite("Trash/a.md", "delete", scope), null);
    assert.equal(checkWrite("Trash/a.md", "create", scope), "Write access denied: Trash/ allows only delete, so 'Trash/a.md' can't be created.");
    assert.equal(checkWrite("Live/a.md", "delete", scope), "Write access denied: Live/ allows only update, so 'Live/a.md' can't be deleted or moved.");
});

test("a root-only scope covers every path, at every depth", () => {
    const scope = parseWriteFolders("/:create+update");
    assert.deepEqual(allowed("root.md", scope), ["create", "update"]);
    assert.deepEqual(allowed("a/b/c/d.md", scope), ["create", "update"]);
    assert.equal(checkWrite("a/b.md", "delete", scope), "Write access denied: / allows only create+update, so 'a/b.md' can't be deleted or moved.");
    assert.deepEqual(allowed("/abs.md", parseWriteFolders("/")), ALL);
});

test("three levels of nesting: the deepest matching folder applies", () => {
    const scope = parseWriteFolders("A:delete,A/B:create,A/B/C,/:update");
    assert.deepEqual(allowed("A/x.md", scope), ["delete"]);
    assert.deepEqual(allowed("A/B/x.md", scope), ["create"]);
    assert.deepEqual(allowed("A/B/C/x.md", scope), ALL);
    assert.deepEqual(allowed("A/B/C/D/x.md", scope), ALL);
    assert.deepEqual(allowed("A/BC/x.md", scope), ["delete"], "boundary-aware at depth");
    assert.deepEqual(allowed("Z/x.md", scope), ["update"]);
    // Order in the list doesn't matter.
    const reversed = parseWriteFolders("/:update,A/B/C,A/B:create,A:delete");
    for (const p of ["A/x.md", "A/B/x.md", "A/B/C/x.md", "Z/x.md"]) assert.deepEqual(allowed(p, reversed), allowed(p, scope), p);
});

test("case variants: a folder listed in lower case doesn't grant its other spellings more", () => {
    // An exact match is needed for any access; the case-folded match can only narrow it.
    const lowerOnly = parseWriteFolders("raw:create");
    assert.deepEqual(allowed("raw/a.md", lowerOnly), ["create"]);
    assert.deepEqual(allowed("Raw/a.md", lowerOnly), [], "no exact match: read-only");
    const withRoot = parseWriteFolders("/,raw:create");
    assert.deepEqual(allowed("Raw/a.md", withRoot), ["create"]);
    assert.deepEqual(allowed("RAW/x/y.md", withRoot), ["create"]);
    assert.deepEqual(allowed("Rawx/a.md", withRoot), ALL, "folding keeps folder boundaries");
    assert.deepEqual(allowed("Other/a.md", withRoot), ALL, "an unrelated folder is not narrowed");
});

test("case variants: checkWrite names the folder and the actions both spellings allow", () => {
    const scope = parseWriteFolders("/,Raw:create+delete");
    assert.equal(checkWrite("raw/a.md", "create", scope), null);
    assert.equal(checkWrite("raw/a.md", "delete", scope), null);
    assert.equal(
        checkWrite("raw/a.md", "update", scope),
        "Write access denied: Raw/ allows only create+delete, so 'raw/a.md' can't be changed.",
    );
});

test("checkWrite: null scope allows every action; traversal is denied whatever the scope", () => {
    for (const action of ["create", "update", "delete"] as const) {
        assert.equal(checkWrite("any/where.md", action, null), null);
        assert.equal(checkWrite("MCP/../x.md", action, parseWriteFolders("/")), "Write access denied: 'MCP/../x.md' is outside the writable folders (/).");
    }
});

test("describeWriteScope: permissions in a fixed order, the root as '/'", () => {
    assert.equal(
        describeWriteScope(parseWriteFolders("/:delete+create,Raw:update")),
        " Writes are only allowed inside: / (create+delete only), Raw/ (update only)." +
        " create = add new files, update = change existing files, delete = delete or move files away; the most specific folder applies.",
    );
    assert.equal(describeWriteScope(parseWriteFolders("/")), " Writes are only allowed inside: /.");
});

// --- Review fixes: paths spelled the way the backends resolve them ---

test("backslashes, repeated slashes and './' are matched as the backends resolve them", () => {
    // LiveSync maps '\' to '/' and collapses slashes before deriving a document id,
    // so these all name Raw/a.md and must get Raw's permissions, not the root rule's.
    const scope = parseWriteFolders("/,Raw:create");
    for (const p of ["Raw\\a.md", "Raw//a.md", "./Raw/a.md", "Raw/./a.md", "\\Raw\\a.md", "Projects/../Raw/a.md"]) {
        assert.ok(!allowedActions(p, scope).has("update"), `${p} must not be updatable`);
        assert.ok(!allowedActions(p, scope).has("delete"), `${p} must not be deletable`);
    }
    assert.deepEqual(allowed("Raw\\a.md", scope), ["create"]);
    assert.deepEqual(allowed("Raw\\..\\x.md", scope), [], "backslash traversal");
    const nested = parseWriteFolders("Projects,Projects/Raw:create");
    assert.deepEqual(allowed("Projects/Raw\\a.md", nested), ["create"]);
});

test("case folding: Unicode case pairs and Windows trailing dots/spaces can't escape a rule", () => {
    const scope = parseWriteFolders("/,Sources:create");
    assert.deepEqual(allowed("ſources/a.md", scope), ["create"], "long s folds with s");
    assert.deepEqual(allowed("Sources./a.md", scope), ["create"], "Windows strips trailing dots");
    assert.deepEqual(allowed("Sources /a.md", scope), ["create"], "and trailing spaces");
});

test("parseWriteFolders: case variants count as duplicates", () => {
    assert.throws(() => parseWriteFolders("/,raw,Raw:create"), {
        message: "WRITE_FOLDERS: 'Raw' is listed more than once (also as 'raw'; folder names are compared ignoring case).",
    });
});

test("parseWriteFolders: folders that could never match are rejected", () => {
    assert.throws(() => parseWriteFolders("Raw\\Sub:create"), /uses a backslash/);
    assert.throws(() => parseWriteFolders("./Raw:create"), /'\.' or '\.\.' folder segment/);
    assert.throws(() => parseWriteFolders("Raw/../x"), /'\.' or '\.\.' folder segment/);
    assert.throws(() => parseWriteFolders("Raw//Sub"), /empty/);
});

test("checkWrite names the folder that withholds the action", () => {
    assert.equal(
        checkWrite("Raw/sub/a.md", "update", parseWriteFolders("Raw:create,raw/sub")),
        "Write access denied: Raw/ allows only create, so 'Raw/sub/a.md' can't be changed.",
    );
    assert.equal(
        checkWrite("Raw/a.md", "update", parseWriteFolders("/:delete,raw:create")),
        "Write access denied: raw/ allows only create, so 'Raw/a.md' can't be changed.",
    );
});

test("writeScopeWarnings flags a comma where '+' was meant", () => {
    assert.deepEqual(writeScopeWarnings(parseWriteFolders("MCP,Raw:create")), []);
    const [w] = writeScopeWarnings(parseWriteFolders("Raw:create,update"));
    assert.match(w, /'update' is read as a fully writable folder named 'update\/'.*'Raw:create\+update'/);
});
