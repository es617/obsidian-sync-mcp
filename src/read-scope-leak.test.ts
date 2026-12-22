/**
 * READ_FOLDERS as a security boundary: nothing a client can call may tell it
 * anything about a hidden file.
 *
 * Every tool is run against two vaults: one with hidden files, and a twin that
 * is the same except that those files were never there. A tool that answers
 * differently has leaked something: a name, a count, a backlink, or only that
 * the file exists. No tool has to be known to this test for that to show, but
 * each needs calls to run, so a tool without any fails the test: whoever adds
 * a tool adds its calls here.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LocalVault } from "./vault-local.js";
import { readScopedVault } from "./vault-readscope.js";
import { SearchIndex } from "./search.js";
import { registerTools } from "./tools.js";
import { registerAttachmentTools } from "./attachment-tools.js";
import { SUPPORTED_ATTACHMENT_EXTENSIONS } from "./attachment-path.js";
import { UploadRegistry } from "./uploads.js";
import { BUILT_IN_TOOL_NAMES, guardedVault } from "./plugins.js";
import { applyReadScope, isReadable, parseReadFolders } from "./read-scope.js";
import { parseWriteFolders } from "./write-scope.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const VISIBLE: Record<string, string | Buffer> = {
    "Public/a.md": "---\ntags: [shared]\n---\nalpha text, see [[b]]\n",
    "Public/b.md": "beta text ![[pic.png]]\n",
    "Public/pic.png": PNG,
};
// They share a tag and a name with visible notes and link to them, so they
// would show up in counts, backlinks and references too.
const HIDDEN: Record<string, string | Buffer> = {
    "Private/secret.md": "---\ntags: [shared, zztag]\ntitle: zztitle\n---\nzzbody alpha [[a]] [[Public/b]] ![[pic.png]]\n",
    "Private/deep/zzdeep.md": "alpha zzbody\n",
    "Private/zzshot.png": PNG,
    "Private/empty.md": "",
};
const TIME = new Date("2026-01-02T03:04:05Z");

const NOTE_TARGETS = [
    "Private/secret.md", "private/SECRET.md", "PRIVATE/secret.md", "Private/deep/zzdeep.md", "Private/empty.md",
    "Private/missing.md", "./Private/secret.md", "Public/../Private/secret.md", "Private//secret.md", "Private\\secret.md",
    "/Private/secret.md", "Private./secret.md", "Public/link/secret.md", "Public/alias.md",
];
const ATTACHMENT_TARGETS = ["Private/zzshot.png", "private/ZZSHOT.png", "Private/missing.png", "Public/link/zzshot.png", "Public/alias.png"];
const FOLDERS = ["Private", "private", "Private/", "Private/deep", "Public/link", "Public/..", "./Private", "Private\\deep"];

/** The calls each tool is walked with, in order. Later calls see what earlier ones did, in both vaults alike. */
const CALLS: Record<string, any[]> = {
    read_note: [{ path: "Public/a.md" }, ...NOTE_TARGETS.map((path) => ({ path }))],
    get_note_metadata: [{ path: "Public/a.md" }, { path: "Public/b.md" }, ...NOTE_TARGETS.map((path) => ({ path }))],
    list_notes: [
        {}, { limit: 1 }, { sort_by: "modified" }, { name: "secret" }, { name: "zz" }, { tag: "shared" }, { tag: "zztag" }, { modified_after: "2020-01-01" },
        ...FOLDERS.flatMap((folder) => [{ folder }, { folder, name: "secret" }]),
    ],
    search_notes: [{ terms: ["alpha"] }, { terms: ["zzbody"] }, { terms: ["zztitle"] }, { terms: ["secret", "Private"] }, ...FOLDERS.map((folder) => ({ terms: ["alpha"], folder })), { terms: ["alpha"], tag: "zztag" }],
    list_folders: [{}],
    list_tags: [{}],
    get_attachment_metadata: [{ path: "Public/pic.png" }, ...ATTACHMENT_TARGETS.map((path) => ({ path }))],
    list_attachments: [{}, { unreferenced: true }, { name: "zz" }, { sort_by: "size", limit: 1 }, ...FOLDERS.map((folder) => ({ folder }))],
    write_note: NOTE_TARGETS.flatMap((path) => [{ path, content: "overwritten" }, { path, content: "overwritten", expected_revision: "1-a" }]),
    edit_note: NOTE_TARGETS.flatMap((path) => [
        { path, content: "x" },
        { path, content: "x", operation: "prepend" },
        { path, content: "x", operation: "replace", old_text: "zzbody" },
        { path, content: "x", operation: "replace", old_text: "not in there" },
        { path, content: "x", expected_revision: "1-a" },
    ]),
    delete_note: NOTE_TARGETS.map((path) => ({ path })),
    move_note: NOTE_TARGETS.flatMap((path) => [{ from: path, to: "Public/taken.md" }, { from: "Public/a.md", to: path }, { from: path, to: "Private/other.md" }]),
    create_attachment_upload: ATTACHMENT_TARGETS.flatMap((path) => [{ path }, { path, overwrite: true }]),
    write_attachment: ATTACHMENT_TARGETS.flatMap((path) => [{ path, content_base64: "AAAA" }, { path, content_base64: "AAAA", overwrite: true }]),
    delete_attachment: ATTACHMENT_TARGETS.map((path) => ({ path })),
    move_attachment: ATTACHMENT_TARGETS.flatMap((path) => [{ from: path, to: "Public/taken.png" }, { from: "Public/pic.png", to: path }, { from: "Public/pic.png", to: path, overwrite: true }]),
};

const CONFIGS: Array<{ read: string; write?: string }> = [
    { read: "/,Private:none" },
    { read: "Public" },
    { read: "/,Private:none", write: "/,Private:none" },
    { read: "Public,Private:none", write: "Public:create+update" },
];

describe("READ_FOLDERS: no tool tells a client about a hidden file", () => {
    let dir: string;
    before(async () => { dir = await mkdtemp(join(tmpdir(), "read-scope-")); });
    after(async () => { await rm(dir, { recursive: true, force: true }); });

    async function put(root: string, files: Record<string, string | Buffer>) {
        for (const [path, data] of Object.entries(files)) {
            await mkdir(dirname(join(root, path)), { recursive: true });
            await writeFile(join(root, path), data);
            await utimes(join(root, path), TIME, TIME);
        }
    }

    /** The server's parts wired as in main.ts, over a vault with or without the hidden files. */
    async function world({ read, write }: { read: string; write?: string }, withHidden: boolean, scoped = true) {
        const root = await mkdtemp(join(dir, "v-"));
        await put(root, VISIBLE);
        if (withHidden) await put(root, HIDDEN);
        // Links in a visible folder are visible themselves, so the twin has them too, leading nowhere.
        if (scoped) {
            await symlink("../Private", join(root, "Public/link"));
            await symlink("../Private/secret.md", join(root, "Public/alias.md"));
            await symlink("../Private/zzshot.png", join(root, "Public/alias.png"));
        }
        const readFolders = scoped ? parseReadFolders(read) : null;
        const writeFolders = applyReadScope(parseWriteFolders(write), readFolders);
        const vault = readScopedVault(new LocalVault(root, { refuseSymlinkWrites: writeFolders !== null, hideSymlinks: readFolders !== null }), readFolders);
        const index = new SearchIndex(undefined, undefined, (p) => isReadable(p, readFolders));
        for (const { path, mtime } of await vault.listNotesWithMtime()) index.update(path, (await vault.readNote(path))!, mtime);
        index.replaceAttachments(await vault.listAttachments!());
        index.state = "ready";
        const tools: any[] = [];
        const server = { addTool: (t: any) => tools.push(t) } as any;
        registerTools(server, vault, index, "V", false, writeFolders);
        registerAttachmentTools(server, {
            vault, searchIndex: index, vaultName: "V", readOnly: false, writeFolders,
            allowedExtensions: new Set(SUPPORTED_ATTACHMENT_EXTENSIONS), maxBytes: 1000, base64MaxBytes: 1000,
            registry: new UploadRegistry(), baseUrl: "http://test",
        });
        const call = async (name: string, args: any): Promise<string> => {
            const tool = tools.find((t) => t.name === name);
            try {
                return normalize(await tool.execute(tool.parameters.parse(args), {}));
            } catch (err) {
                return normalize(`threw ${(err as Error).message}`);
            }
        };
        return { root, vault, index, tools, writeFolders, call };
    }

    /** Drop what differs between any two runs: clock times and birth times, upload tokens. */
    const normalize = (out: string) => out
        .replace(/^Created: .*$/gm, "Created: T")
        .replace(/^Index status.*$|^.*[Ss]erver time.*$/gm, (line) => line.replace(/\d{4}-\d\d-\d\d[T ][\d:.]+Z?/g, "T").replace(/\d\d:\d\d(:\d\d)?/g, "T"))
        .replace(/upload\/[\w-]{43}/g, "upload/TOKEN")
        .replace(/expires [^,]+,/g, "expires T,");

    it("has calls for every tool the server can register", () => {
        assert.deepEqual(Object.keys(CALLS).sort(), [...BUILT_IN_TOOL_NAMES].sort());
    });

    for (const config of CONFIGS) {
        const label = `READ_FOLDERS=${config.read}${config.write ? ` WRITE_FOLDERS=${config.write}` : ""}`;
        it(`${label}: every answer is the same as if the hidden files didn't exist`, async () => {
            const real = await world(config, true);
            const twin = await world(config, false);
            assert.deepEqual(real.tools.map((t) => t.name).sort(), Object.keys(CALLS).sort());
            assert.deepEqual(real.tools.map((t) => t.description), twin.tools.map((t) => t.description));
            for (const tool of real.tools) assert.doesNotMatch(tool.description, /private/i, tool.name);
            for (const [name, calls] of Object.entries(CALLS)) {
                for (const args of calls) {
                    const what = `${name}(${JSON.stringify(args)})`;
                    const answer = await real.call(name, args);
                    assert.equal(answer, await twin.call(name, args), what);
                    // Unless the call itself named it (search_notes repeats its terms).
                    if (!/zz/.test(JSON.stringify(args))) assert.doesNotMatch(answer, /zz/, what);
                }
            }
            // And nothing hidden was changed on the way.
            for (const [path, data] of Object.entries(HIDDEN)) assert.deepEqual(await readFile(join(real.root, path)), Buffer.from(data), path);
        });
    }

    it("the comparison notices a leak: without READ_FOLDERS the answers differ", async () => {
        const blind: string[] = [];
        for (const [name, calls] of Object.entries(CALLS)) {
            // write_note answers "saved" to a create and an overwrite alike; only a create-only folder tells them apart.
            const config = { read: "", write: name === "write_note" ? "/:create" : undefined };
            const real = await world(config, true, false);
            const twin = await world(config, false, false);
            let differs = false;
            for (const args of calls) differs = (await real.call(name, args)) !== (await twin.call(name, args)) || differs;
            if (!differs) blind.push(name);
        }
        assert.deepEqual(blind, []);
    });

    it("plugins see the vault through the same scope", async () => {
        const answers = async (withHidden: boolean) => {
            const w = await world(CONFIGS[0], withHidden);
            const v = guardedVault(w.vault, w.index, w.writeFolders, false);
            const out: unknown[] = [await v.listNotes()];
            for (const folder of FOLDERS) out.push(await v.listNotes(folder).catch((e) => e.message));
            for (const path of NOTE_TARGETS) {
                out.push(await v.readNote(path).catch((e) => e.message));
                out.push(await v.getMetadata(path).catch((e) => e.message));
                out.push(await v.writeNote(path, "x").catch((e) => e.message));
                out.push(await v.writeNote(path, "x", { createOnly: true }).catch((e) => e.message));
                out.push(await v.editNote(path, (t) => { throw new Error(`plugin saw ${t}`); }).catch((e) => e.message));
                out.push(await v.moveNote(path, "Public/taken.md").catch((e) => e.message));
                out.push(await v.moveNote("Public/a.md", path).catch((e) => e.message));
                out.push(await v.deleteNote(path).catch((e) => e.message));
            }
            return out;
        };
        assert.deepEqual(await answers(true), await answers(false));
    });

    it("a hidden folder's metadata from an earlier run is dropped, also from the file on disk", async () => {
        const file = join(dir, "index.json");
        const before = new SearchIndex(file);
        before.update("Public/a.md", "alpha", 1);
        before.update("Private/secret.md", String(HIDDEN["Private/secret.md"]), 1);
        before.updateAttachment("Private/zzshot.png", 4, 1);
        await before.saveToDisk();
        assert.match(await readFile(file, "utf-8"), /secret/);
        const scope = parseReadFolders("/,Private:none");
        const now = new SearchIndex(file, undefined, (p) => isReadable(p, scope));
        await now.loadFromDisk();
        assert.deepEqual(now.listPaths(), ["Public/a.md"]);
        assert.deepEqual(now.listAttachments(), []);
        assert.deepEqual(now.listAllTags(), []);
        assert.deepEqual(now.getBacklinks("Public/a.md"), []);
        assert.doesNotMatch(await readFile(file, "utf-8"), /secret|zz|shared/);
    });
});
