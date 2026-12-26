import { test } from "node:test";
import assert from "node:assert/strict";
import { describeReadScope, isReadable, parseReadFolders, readScopeWarnings, showsFolder, visibleWriteRules } from "./read-scope.js";
import { allowedActions, checkWrite, describeFolders, describeWriteScope, parseWriteFolders, writeScopeWarnings, WRITE_ACTIONS, type WriteAction } from "./write-scope.js";
import { readScopedVault, refuseWrite } from "./vault-readscope.js";
import type { VaultBackend } from "./vault-backend.js";

const readable = (path: string, raw: string) => isReadable(path, parseReadFolders(raw));

/** Both variables wired as in main.ts: the refusal for a write, or null when it is allowed. */
function configure(write: string | undefined, read: string) {
    const readFolders = parseReadFolders(read);
    const writeFolders = visibleWriteRules(parseWriteFolders(write), readFolders);
    const vault = readScopedVault({} as VaultBackend, readFolders);
    return { writeFolders, refuse: (path: string, action: WriteAction) => refuseWrite(vault, path, action, writeFolders) };
}
const writable = (path: string, write: string | undefined, read: string) => configure(write, read).refuse(path, "create") === null;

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
    // Read as a folder named 'Private:none', this would leave Private visible.
    assert.throws(() => parseReadFolders("/,Private:none:none"), /READ_FOLDERS: 'Private:none:none' has a ':' in the folder name/);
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
    assert.deepEqual(writeScopeWarnings(scope), []);
    assert.match(writeScopeWarnings(parseWriteFolders("/,none"))[0], /folder named 'none\/'.*'<folder>:none'/);
});

test("describeFolders names a read-only folder only as an exception inside a writable one", () => {
    const describe = (raw: string) => describeFolders(parseWriteFolders(raw)!);
    assert.equal(describe("Homelab,Archive:none,Archive/Old:none"), "Homelab/");
    assert.equal(describe("Homelab,Homelab/Keys:none"), "Homelab/, Homelab/Keys/ (read-only)");
    assert.equal(describe("Archive:none"), "none");
    // The legend explains create, update and delete, which none of these entries mention.
    assert.equal(describeWriteScope(parseWriteFolders("/,Archive:none")), " Writes are only allowed inside: /, Archive/ (read-only).");
});

test("describeReadScope: what the server logs at startup", () => {
    const describe = (raw: string) => describeReadScope(parseReadFolders(raw)!);
    assert.equal(describe("/,Private:none,Diary:none"), "reads restricted to /, except Private/, Diary/");
    assert.equal(describe("Homelab,Projects"), "reads restricted to Homelab/, Projects/");
});

test("showsFolder: everything without a scope, nothing for a folder that isn't a string", () => {
    assert.equal(showsFolder("Any", null), true);
    assert.equal(showsFolder(new String("Public") as any, parseReadFolders("/,Private:none")), false);
});

test("hidden means not writable, whether or not WRITE_FOLDERS is set", () => {
    const read = "Homelab,Projects,Homelab/Keys:none";
    for (const write of [undefined, "/", "Homelab"]) {
        assert.equal(writable("Homelab/a.md", write, read), true);
        for (const hidden of ["Homelab/Keys/a.md", "homelab/keys/a.md", "Diary/a.md", "root.md"]) assert.equal(writable(hidden, write, read), false, hidden);
        assert.equal(writable("Projects/a.md", write, read), write !== "Homelab");
    }
});

test("the two variables may spell a folder differently where each allows it", () => {
    assert.equal(writable("projects/a.md", "projects", "/,Projects"), true);
    assert.equal(writable("projects/a.md", "projects:create", "/,Private:none,Projects"), true);
});

test("a WRITE_FOLDERS entry with nothing readable in it stops startup", () => {
    assert.throws(() => configure("Private", "/,Private:none"), /'Private' is writable but hidden by READ_FOLDERS/);
    assert.throws(() => configure("Private/Sub:create", "Homelab"), /hidden by READ_FOLDERS/);
    assert.throws(() => configure("homelab", "Homelab"), /spell the folder the same way/);
    // Partly readable is fine, and so is an entry that grants nothing.
    assert.doesNotThrow(() => configure("Homelab", "Homelab/Docs"));
    assert.doesNotThrow(() => configure("/,Private:none", "/,Private:none"));
});

test("clients are never told the name of a hidden folder", () => {
    for (const [write, read] of [
        [undefined, "/,Secret:none"],
        ["/,Secret:none", "/,Secret:none"],
        ["Homelab:create", "Homelab,Homelab/Secret:none"],
        ["Homelab,Secret:none", "Homelab,Projects,Secret:none"],
    ] as const) {
        const { writeFolders, refuse } = configure(write, read);
        assert.doesNotMatch(describeWriteScope(writeFolders), /secret/i, read);
        for (const path of ["elsewhere.md", "Homelab/a.md", "Other/a.md"]) {
            for (const action of WRITE_ACTIONS) assert.doesNotMatch(refuse(path, action) ?? "", /secret/i);
        }
    }
    assert.equal(configure(undefined, "/,Secret:none").refuse("Secret/a.md", "create"), "Write access denied: 'Secret/a.md' is not in a writable folder.");
    // Where WRITE_FOLDERS refuses anyway, a hidden folder answers like a visible one.
    const { refuse } = configure("Homelab", "/,Secret:none");
    assert.equal(refuse("Secret/a.md", "create")!.replace("Secret", "Projects"), refuse("Projects/a.md", "create"));
});

test("a rule is only left out of the write scope when it covers nothing visible", () => {
    // Dropping Secret:none here would make the visible Secret/Pub writable through '/'.
    assert.equal(writable("Secret/Pub/a.md", "/,Secret:none", "/,Secret:none,Secret/Pub"), false);
    // Projects/ as spelled is hidden, but the rule also makes projects/ read-only.
    assert.equal(writable("projects/a.md", "/,Projects:none", "projects"), false);
});

test("spellings that share a LiveSync document ID count as one folder", () => {
    // LiveSync derives the ID from the lower-cased path, after NFC in newer vaults and as it is in older ones.
    const ids = [(p: string) => p.toLowerCase(), (p: string) => p.normalize("NFC").toLowerCase()];
    const accents = ["", "\u0301", "\u0308", "\u0307", "\u0308\u0301"];
    let pairs = 0;
    for (const id of ids) {
        const first = new Map<string, string>();
        for (let code = 0x41; code < 0x2200; code++) {
            const letter = String.fromCodePoint(code);
            if (!/\p{L}/u.test(letter)) continue;
            for (const accent of accents) {
                const folder = `x${letter}${accent}x`;
                const twin = first.get(id(folder));
                if (twin === undefined) { first.set(id(folder), folder); continue; }
                assert.equal(readable(`${folder}/a.md`, `/,${twin}:none`), false, `${escape(folder)} reaches ${escape(twin)}`);
                assert.equal(readable(`${twin}/a.md`, `/,${folder}:none`), false, `${escape(twin)} reaches ${escape(folder)}`);
                pairs++;
            }
        }
    }
    assert.ok(pairs > 1000, `only ${pairs} pairs`);
});

test("both variables together behave like a model written without the code under test", () => {
    const names = ["A", "B", "a"];
    // mulberry32: every bit is usable, unlike the low bits of a power-of-two LCG, which repeat after a few draws.
    let state = 7;
    const pick = (n: number) => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    type Entry = { folder: string; perms: string };
    const entries = (perms: string[]): Entry[] => Array.from({ length: 1 + pick(4) }, () => ({
        folder: pick(4) === 0 ? "" : Array.from({ length: 1 + pick(3) }, () => names[pick(3)]).join("/"),
        perms: perms[pick(perms.length)],
    }));
    const raw = (list: Entry[]) => list.map((e) => (e.folder || "/") + (e.perms && `:${e.perms}`)).join(",");
    const duplicates = (list: Entry[]) => new Set(list.map((e) => e.folder.toLowerCase())).size < list.length;

    // The model: go up from the file's folder until an entry names it, once as spelled and once in lower case.
    const governing = (file: string, list: Entry[], key: (s: string) => string): Entry | undefined => {
        for (let dir = file; dir !== ""; ) {
            dir = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
            const entry = list.find((e) => key(e.folder) === key(dir));
            if (entry) return entry;
        }
        return undefined;
    };
    const grants = (file: string, list: Entry[], granted: (perms: string) => boolean) =>
        [(s: string) => s, (s: string) => s.toLowerCase()].every((key) => {
            const entry = governing(file, list, key);
            return entry !== undefined && granted(entry.perms);
        });
    const shows = (file: string, read: Entry[]) => grants(file, read, (p) => p !== "none");

    // Every folder up to four levels: one deeper than the entries, so each is tried from inside too.
    const folders = [""];
    for (let from = 0, level = 0; level < 4; level++) {
        for (const end = folders.length; from < end; from++) for (const n of names) folders.push(folders[from] ? `${folders[from]}/${n}` : n);
    }
    const showsBelow = (folder: string, read: Entry[]) =>
        folders.some((f) => (folder === "" || f === folder || f.startsWith(folder + "/")) && shows(f ? `${f}/x` : "x", read));

    const distinct = new Set<string>();
    const seen: Record<string, number> = {};
    const count = (what: string) => { seen[what] = (seen[what] ?? 0) + 1; };
    for (let i = 0; i < 12000; i++) {
        const read = entries(["", "", "none"]);
        const write = pick(4) === 0 ? null : entries(["", "create", "update+delete", "none"]);
        const where = `READ_FOLDERS=${raw(read)} WRITE_FOLDERS=${write && raw(write)}`;
        const start = () => configure(write ? raw(write) : undefined, raw(read));
        const refused =
            duplicates(read) ? /listed more than once/
                : read.every((e) => e.perms === "none") ? /hides the whole vault/
                    : write && duplicates(write) ? /listed more than once/
                        : write?.some((e) => e.perms !== "none" && !showsBelow(e.folder, read)) ? /is writable but hidden/ : null;
        if (refused) {
            assert.throws(start, refused, where);
            count(`refused: ${refused.source}`);
            continue;
        }
        const { refuse } = start();
        const scope = parseReadFolders(raw(read));
        const path = [...Array.from({ length: pick(5) }, () => names[pick(3)]), "n.md"].join("/");
        distinct.add(`${where} ${path}`);
        assert.equal(isReadable(path, scope), shows(path, read), `${path} ${where}`);
        count(shows(path, read) ? "visible" : "hidden");
        for (const action of WRITE_ACTIONS) {
            const expected = shows(path, read) && (write === null || grants(path, write, (p) => p === "" || p.split("+").includes(action)));
            assert.equal(refuse(path, action) === null, expected, `${action} ${path} ${where}`);
            count(expected ? "writable" : "not writable");
        }
        const folder = folders[pick(40)];
        assert.equal(showsFolder(folder, scope), showsBelow(folder, read), `showsFolder '${folder}' ${where}`);
        count(showsBelow(folder, read) ? "folder shown" : "folder not shown");
    }
    assert.ok(distinct.size > 2000, `only ${distinct.size} distinct cases`);
    // Each outcome has to come up often, or the comparison says nothing about it.
    assert.equal(Object.keys(seen).length, 9, JSON.stringify(seen));
    for (const [what, n] of Object.entries(seen)) assert.ok(n > 200, `${what}: only ${n}`);
});

test("readScopeWarnings flags a comma where ':' was meant", () => {
    assert.match(readScopeWarnings(parseReadFolders("/,Private,none"))[0], /folder named 'none\/'/);
    assert.deepEqual(readScopeWarnings(parseReadFolders("/,Private:none")), []);
});
