import { test } from "node:test";
import assert from "node:assert/strict";
import { applyReadScope, isReadable, parseReadFolders, readScopeWarnings } from "./read-scope.js";
import { allowedActions, checkWrite, describeFolders, describeWriteScope, parseWriteFolders, writeScopeWarnings, WRITE_ACTIONS } from "./write-scope.js";

const readable = (path: string, raw: string) => isReadable(path, parseReadFolders(raw));
const combined = (write: string | undefined, read: string) => applyReadScope(parseWriteFolders(write), parseReadFolders(read));

test("parseReadFolders: unset or empty is unrestricted", () => {
    for (const raw of [undefined, "", "  "]) assert.equal(parseReadFolders(raw), null);
    assert.equal(isReadable("any/where.md", null), true);
});

test("parseReadFolders: refuses what can't be meant, never falling back to 'everything'", () => {
    assert.throws(() => parseReadFolders(","), /lists no folder/);
    assert.throws(() => parseReadFolders("Private:none"), /hides the whole vault.*'\/,Private:none'/);
    assert.throws(() => parseReadFolders("Notes:read"), /READ_FOLDERS: unknown permission 'read' in 'Notes:read'/);
    assert.throws(() => parseReadFolders("Notes:"), /unknown permission ''/);
    assert.throws(() => parseReadFolders("Notes:none+none"), /unknown permission 'none\+none'/);
    assert.throws(() => parseReadFolders(":none"), /READ_FOLDERS: ':none' has no folder/);
    assert.throws(() => parseReadFolders("/,Private:none,private"), /READ_FOLDERS: 'private' is listed more than once/);
    assert.throws(() => parseReadFolders("/,a\\b:none"), /backslash/);
});

test("an allowlist hides everything else, including the vault root", () => {
    assert.equal(readable("Homelab/a.md", "Homelab,Projects"), true);
    assert.equal(readable("Homelab/deep/a.md", "Homelab,Projects"), true);
    assert.equal(readable("root.md", "Homelab"), false);
    assert.equal(readable("Homelab.md", "Homelab"), false);
    assert.equal(readable("Homelab-old/a.md", "Homelab"), false);
});

test("':none' hides a folder; the most specific entry wins", () => {
    const raw = "/,Private:none,Private/Shared";
    assert.equal(readable("root.md", raw), true);
    assert.equal(readable("Private/a.md", raw), false);
    assert.equal(readable("Private/Shared/a.md", raw), true);
    assert.equal(readable("Private/Shared-old/a.md", raw), false);
});

test("other spellings of a hidden folder stay hidden", () => {
    const raw = "/,Private:none,Café:none";
    for (const p of ["private/a.md", "PRIVATE/a.md", "Private./a.md", "Private /a.md", "//Private/a.md", "./Private/a.md", "Private\\a.md", "x/../Private/a.md", "Cafe\u0301/a.md"]) {
        assert.equal(readable(p, raw), false, p);
    }
    // A case variant of an allowed folder isn't the folder that was listed.
    assert.equal(readable("homelab/a.md", "Homelab"), false);
});

test("folder lengths are compared as matched, not as written", () => {
    // 'A....' folds to 'a': written longer than 'A/B', but the less specific of the two.
    assert.equal(readable("a/b/x.md", "/,A....,A/B:none"), false);
});

test("a path that isn't a string is hidden", () => {
    let reads = 0;
    const shifty = { toString: () => (reads++ ? "Private/a.md" : "Public/a.md") };
    assert.equal(isReadable(shifty as any, parseReadFolders("Public")), false);
    assert.equal(isReadable(new String("Public/a.md") as any, parseReadFolders("Public")), false);
});

test("WRITE_FOLDERS accepts 'none': readable, never written", () => {
    const scope = parseWriteFolders("/,Archive:none");
    assert.deepEqual([...allowedActions("Archive/a.md", scope)], []);
    assert.equal(allowedActions("Other/a.md", scope).size, 3);
    assert.equal(checkWrite("Archive/a.md", "update", scope), "Write access denied: Archive/ is read-only, so 'Archive/a.md' can't be changed.");
    assert.equal(describeFolders(scope!), "/, Archive/ (read-only)");
    assert.throws(() => parseWriteFolders("Raw:create+none"), /can't be combined/);
    assert.match(writeScopeWarnings(parseWriteFolders("Archive:none"))[0], /no folder is writable/);
});

test("applyReadScope: hidden means not writable, whether or not WRITE_FOLDERS is set", () => {
    for (const write of [undefined, "/", "Homelab"]) {
        const scope = combined(write, "Homelab,Projects,Homelab/Keys:none");
        assert.equal(allowedActions("Homelab/a.md", scope).size, 3);
        assert.equal(allowedActions("Homelab/Keys/a.md", scope).size, 0);
        assert.equal(allowedActions("homelab/keys/a.md", scope).size, 0);
        assert.equal(allowedActions("Diary/a.md", scope).size, 0);
        assert.equal(allowedActions("Projects/a.md", scope).size, write === "Homelab" ? 0 : 3);
    }
    assert.equal(applyReadScope(null, null), null);
});

test("applyReadScope: a WRITE_FOLDERS entry with nothing readable in it stops startup", () => {
    assert.throws(() => combined("Private", "/,Private:none"), /'Private' is writable but hidden by READ_FOLDERS/);
    assert.throws(() => combined("Private/Sub:create", "Homelab"), /hidden by READ_FOLDERS/);
    assert.throws(() => combined("homelab", "Homelab"), /spell the folder the same way/);
    // Partly readable is fine, and so is an entry that grants nothing.
    assert.doesNotThrow(() => combined("Homelab", "Homelab/Docs"));
    assert.doesNotThrow(() => combined("/,Private:none", "/,Private:none"));
});

test("clients are never told the name of a hidden folder", () => {
    for (const [write, read] of [
        [undefined, "/,Secret:none"],
        ["/,Secret:none", "/,Secret:none"],
        ["Homelab:create", "Homelab,Homelab/Secret:none"],
        ["Homelab", "Homelab,Projects,Secret:none"],
    ] as const) {
        const scope = combined(write, read);
        assert.doesNotMatch(describeWriteScope(scope), /secret/i, read);
        for (const path of ["elsewhere.md", "Homelab/a.md", "Other/a.md"]) {
            for (const action of WRITE_ACTIONS) assert.doesNotMatch(checkWrite(path, action, scope) ?? "", /secret/i);
        }
    }
    // Nothing to tell when all but hidden folders is writable.
    assert.equal(describeWriteScope(combined(undefined, "/,Secret:none")), "");
    assert.equal(checkWrite("Secret/a.md", "create", combined(undefined, "/,Secret:none")), "Write access denied: 'Secret/a.md' is not in a writable folder.");
    // With an allowlist a hidden folder answers like any folder that isn't listed.
    const scope = combined("Homelab", "Homelab,Secret:none");
    assert.equal(checkWrite("Secret/a.md", "create", scope)!.replace("Secret", "Nowhere"), checkWrite("Nowhere/a.md", "create", scope));
});

test("applyReadScope equals checking both variables, over generated configurations", () => {
    const names = ["A", "B", "a"];
    let seed = 7;
    const pick = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    const folder = () => (pick(4) === 0 ? "/" : Array.from({ length: 1 + pick(3) }, () => names[pick(3)]).join("/"));
    const list = (perms: string[]) => Array.from({ length: 1 + pick(4) }, () => folder() + perms[pick(perms.length)]).join(",");
    let compared = 0;
    for (let i = 0; i < 20000; i++) {
        let read, write, scope;
        try {
            read = parseReadFolders(list(["", "", ":none"]));
            write = pick(4) === 0 ? null : parseWriteFolders(list(["", ":create", ":update+delete", ":none"]));
            scope = applyReadScope(write, read);
        } catch { continue; } // A list this test isn't about: duplicates, nothing visible.
        const path = [...Array.from({ length: pick(4) }, () => names[pick(3)]), "n.md"].join("/");
        const both = isReadable(path, read) ? [...allowedActions(path, write)].sort() : [];
        assert.deepEqual([...allowedActions(path, scope)].sort(), both, JSON.stringify({ read, path }));
        compared++;
    }
    assert.ok(compared > 5000, `only ${compared} compared`);
});

test("readScopeWarnings flags a comma where ':' was meant", () => {
    assert.match(readScopeWarnings(parseReadFolders("/,Private,none"))[0], /folder named 'none\/'/);
    assert.deepEqual(readScopeWarnings(parseReadFolders("/,Private:none")), []);
});
