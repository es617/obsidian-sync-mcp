import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { buildEmbed, appendBlock, hasEmbed, parseEmbedArgs, embedInNote } from "./embed.js";
import { registerAttachmentTools } from "./attachment-tools.js";
import { UploadRegistry, mountAttachmentUpload, UPLOAD_ROUTE_PREFIX } from "./uploads.js";
import { memoryAttachments } from "./attachment-test-fixtures.js";
import { SUPPORTED_ATTACHMENT_EXTENSIONS } from "./attachment-path.js";
import { SearchIndex } from "./search.js";
import { parseWriteFolders, type WriteScope } from "./write-scope.js";
import { parseReadFolders } from "./read-scope.js";
import { readScopedVault } from "./vault-readscope.js";
import { hiddenWriteMessage, type VaultBackend } from "./vault-backend.js";
import { noteLinker } from "./deeplink.js";

describe("buildEmbed", () => {
    it("builds plain and captioned embeds with escaped markdown-active characters", () => {
        assert.equal(buildEmbed("A/x.png"), "![[A/x.png]]");
        assert.equal(
            buildEmbed("x.png", { caption: "Folie:\n Produktivität *AT* _v1_" }),
            "![[x.png]]\n*Folie: Produktivität \\*AT\\* \\_v1\\_*",
        );
        assert.equal(
            buildEmbed("x.png", { caption: "trailing\\" }),
            "![[x.png]]\n*trailing\\\\*",
        );
        assert.equal(
            buildEmbed("x.png", { caption: "a %%secret%% [[Note]] <b>hi</b> `code`" }),
            "![[x.png]]\n*a \\%\\%secret\\%\\% \\[\\[Note\\]\\] \\<b\\>hi\\</b\\> \\`code\\`*",
        );
        assert.equal(
            buildEmbed("x.png", { caption: "Q3: +50% (2026-12-26)" }),
            "![[x.png]]\n*Q3: +50% (2026-12-26)*",
        );
        assert.equal(buildEmbed("x.png", { caption: "a\r\r# heading\r- item" }), "![[x.png]]\n*a # heading - item*");
    });
});

describe("appendBlock", () => {
    it("appends with a blank line across empty, bare, LF, CRLF, and frontmatter-only notes", () => {
        assert.equal(appendBlock("", "B"), "B\n");
        assert.equal(appendBlock("text", "B"), "text\n\nB\n");
        assert.equal(appendBlock("text\n", "B"), "text\n\nB\n");
        assert.equal(appendBlock("text\n\n", "B"), "text\n\nB\n");
        assert.equal(appendBlock("text\r\n", "B"), "text\r\n\nB\n");
        assert.equal(appendBlock("text\r\n\r\n", "B"), "text\r\n\r\nB\n");
        assert.equal(appendBlock("---\ntags: [a]\n---", "B"), "---\ntags: [a]\n---\n\nB\n");
        assert.equal(appendBlock(appendBlock("intro", "B1"), "B2"), "intro\n\nB1\n\nB2\n");
    });
});

describe("hasEmbed", () => {
    it("matches exact, sized, and anchored embeds without matching other paths", () => {
        assert.equal(hasEmbed("see ![[A/x.png]] here", "A/x.png"), true);
        assert.equal(hasEmbed("![[A/x.png|400]]", "A/x.png"), true);
        assert.equal(hasEmbed("![[A/doc.pdf#page=2]]", "A/doc.pdf"), true);
        assert.equal(hasEmbed("![[A/x.png.bak]]", "A/x.png"), false);
        assert.equal(hasEmbed("![[Other/x.png]]", "A/x.png"), false);
        assert.equal(hasEmbed("[[A/x.png]]", "A/x.png"), false);
    });
});

describe("parseEmbedArgs", () => {
    it("validates combinations", () => {
        assert.deepEqual(parseEmbedArgs({}), { request: null });
        assert.match(parseEmbedArgs({ caption: "x" }).error!, /only applies together with embed_in_note/);
        assert.deepEqual(parseEmbedArgs({ embed_in_note: "a.md", caption: "hi" }), { request: { note: "a.md", caption: "hi" } });
        assert.deepEqual(parseEmbedArgs({ embed_in_note: "a.md" }), { request: { note: "a.md", caption: undefined } });
    });
});

function toolSetup(opts: {
    writeFolders?: WriteScope;
    wrapVault?: (v: VaultBackend) => VaultBackend;
    onEmbedError?: (note: string, err: unknown) => void;
} = {}) {
    const base = memoryAttachments();
    const vault = opts.wrapVault ? opts.wrapVault(base.vault) : base.vault;
    const tools: any[] = [];
    const searchIndex = new SearchIndex();
    searchIndex.state = "ready";
    const registry = new UploadRegistry();
    registerAttachmentTools({ addTool: (t: any) => tools.push(t) } as any, {
        vault, searchIndex, noteLink: noteLinker("V"), readOnly: false, writeFolders: opts.writeFolders ?? null,
        allowedExtensions: new Set(SUPPORTED_ATTACHMENT_EXTENSIONS),
        maxBytes: 1000, base64MaxBytes: 100, registry, baseUrl: "https://mcp.example.com",
        onEmbedError: opts.onEmbedError,
    });
    const call = (name: string, args: any) => {
        const tool = tools.find((t) => t.name === name);
        return tool.execute(tool.parameters.parse(args));
    };
    return { call, files: base.files, notes: base.notes, vault, searchIndex, registry };
}

const b64 = Buffer.from([1, 2, 3]).toString("base64");
const b64v2 = Buffer.from([4, 5, 6]).toString("base64");

describe("write_attachment with embed_in_note", () => {
    it("saves the file and appends the embed with caption", async () => {
        const { call, files, notes, searchIndex } = toolSetup();
        notes.set("Notes/talk.md", "# Talk\nSlides:");
        const out = await call("write_attachment", {
            path: "Attachments/s1.png", content_base64: b64,
            embed_in_note: "Notes/talk.md", caption: "Agenda",
        });
        assert.ok(files.has("Attachments/s1.png"));
        assert.equal(notes.get("Notes/talk.md"), "# Talk\nSlides:\n\n![[Attachments/s1.png]]\n*Agenda*\n");
        assert.match(out, /Embedded in Notes\/talk\.md\./);
        assert.deepEqual(searchIndex.getAttachmentReferences("Attachments/s1.png"), ["Notes/talk.md"]);
    });

    it("checks the note and attachment filename before writing, leaving no orphan file", async () => {
        const { call, files, notes } = toolSetup({ writeFolders: parseWriteFolders("Inbox") });
        assert.match(await call("write_attachment", { path: "Inbox/a.png", content_base64: b64, embed_in_note: "Missing.md" }), /outside the writable folders/);
        notes.set("Inbox/n.md", "x");
        assert.match(await call("write_attachment", { path: "Inbox/a.png", content_base64: b64, embed_in_note: "Inbox/nope.md" }), /Note not found/);
        for (const badName of ["Inbox/a#b.png", "Inbox/a|b.png", "Inbox/a[b.png", "Inbox/a]b.png"]) {
            assert.match(
                await call("write_attachment", { path: badName, content_base64: b64, embed_in_note: "Inbox/n.md" }),
                /break wikilink embeds/,
            );
        }
        assert.equal(files.size, 0);
    });

    it("enforces WRITE_FOLDERS update permission on the target note", async () => {
        const { call, files, notes } = toolSetup({ writeFolders: parseWriteFolders("Raw:create,Notes:create+update") });
        notes.set("Raw/n.md", "raw");
        notes.set("Notes/n.md", "ok");
        const denied = await call("write_attachment", { path: "Raw/a.png", content_base64: b64, embed_in_note: "Raw/n.md" });
        assert.match(denied, /allows only create/);
        assert.equal(files.size, 0);
        assert.equal(notes.get("Raw/n.md"), "raw");

        const allowed = await call("write_attachment", { path: "Raw/a.png", content_base64: b64, embed_in_note: "Notes/n.md" });
        assert.match(allowed, /Embedded in Notes\/n\.md\./);
        assert.ok(files.has("Raw/a.png"));
        assert.equal(notes.get("Notes/n.md"), "ok\n\n![[Raw/a.png]]\n");
    });

    it("refuses a note hidden by READ_FOLDERS like edit_note and writes no file", async () => {
        const { call, files, notes } = toolSetup({
            wrapVault: (v) => readScopedVault(v, parseReadFolders("/,Private:none")),
        });
        notes.set("Private/secret.md", "classified");
        const res = await call("write_attachment", {
            path: "Attachments/a.png", content_base64: b64, embed_in_note: "Private/secret.md",
        });
        assert.equal(res, hiddenWriteMessage("Private/secret.md"));
        assert.equal(files.size, 0);
        assert.equal(notes.get("Private/secret.md"), "classified");
    });

    it("does not add a duplicate embed when overwrite=true and the note already embeds the file", async () => {
        const { call, files, notes, vault } = toolSetup();
        notes.set("Notes/doc.md", "intro");
        await call("write_attachment", { path: "Attachments/a.png", content_base64: b64, embed_in_note: "Notes/doc.md" });
        const afterFirst = notes.get("Notes/doc.md");
        let edits = 0;
        const origEdit = vault.editNote!;
        vault.editNote = async (p, apply) => { edits++; return origEdit(p, apply); };

        const out = await call("write_attachment", {
            path: "Attachments/a.png", content_base64: b64v2, overwrite: true, embed_in_note: "Notes/doc.md",
        });
        assert.match(out, /Attachment saved:/);
        assert.match(out, /Already embedded in Notes\/doc\.md/);
        assert.deepEqual([...files.get("Attachments/a.png")!.data], [4, 5, 6]);
        assert.equal(notes.get("Notes/doc.md"), afterFirst);
        assert.equal(edits, 1, "editNote callback ran once and threw EditRefused without rewriting");
    });

    it("reports file saved and hides internal details when embedding throws unexpectedly", async () => {
        const logged: Array<{ note: string; err: unknown }> = [];
        const { call, files, notes, vault } = toolSetup({
            onEmbedError: (note, err) => logged.push({ note, err }),
        });
        notes.set("n.md", "hello");
        vault.editNote = async () => { throw new Error("http://secret:5984 connection reset"); };

        const out = await call("write_attachment", { path: "a.png", content_base64: b64, embed_in_note: "n.md" });
        assert.ok(files.has("a.png"));
        assert.match(out, /Attachment saved: a\.png/);
        assert.match(out, /File saved, but editing n\.md failed\./);
        assert.doesNotMatch(out, /secret:5984/);
        assert.equal(logged.length, 1);
        assert.equal(logged[0].note, "n.md");
    });

    it("uses vault.updateNote when available (CouchDB revision-checked path)", async () => {
        const { vault, notes, searchIndex } = toolSetup();
        notes.set("n.md", "hello");
        let updateCalled = 0;
        let writeCalled = 0;
        vault.writeNote = async () => {
            writeCalled++;
            return true;
        };
        vault.updateNote = async (path, apply) => {
            updateCalled++;
            const content = apply(notes.get(path)!);
            notes.set(path, content);
            return { content, revision: "2-abc", attempts: 1 };
        };
        const res = await embedInNote(vault, searchIndex, null, noteLinker("V"), "pic.png", { note: "n.md" });
        assert.equal(res.ok, true);
        assert.equal(updateCalled, 1);
        assert.equal(writeCalled, 0);
        assert.equal(notes.get("n.md"), "hello\n\n![[pic.png]]\n");
    });
});

describe("create_attachment_upload with embed_in_note", () => {
    it("embeds once the PUT succeeds and reports it in the response", async () => {
        const { call, notes, vault, searchIndex, registry } = toolSetup();
        notes.set("Daily/d.md", "today");
        const msg: string = await call("create_attachment_upload", { path: "Att/p.jpg", embed_in_note: "Daily/d.md", caption: "Whiteboard" });
        assert.match(msg, /embedded in Daily\/d\.md/);
        const token = msg.match(/upload\/([A-Za-z0-9_-]{43})/)![1];
        const app = new Hono();
        mountAttachmentUpload(app, { registry, vault, onEmbed: (p, e) => embedInNote(vault, searchIndex, null, noteLinker("V"), p, e) });
        const res = await app.request(`${UPLOAD_ROUTE_PREFIX}${token}`, { method: "PUT", body: new Uint8Array([1, 2]), duplex: "half" } as RequestInit);
        assert.equal(res.status, 201);
        const body = await res.json();
        assert.equal(body.embedded_in, "Daily/d.md");
        assert.equal(notes.get("Daily/d.md"), "today\n\n![[Att/p.jpg]]\n*Whiteboard*\n");
    });

    it("does not duplicate the embed when overwriting via upload", async () => {
        const { call, notes, vault, searchIndex, registry } = toolSetup();
        notes.set("Daily/d.md", "today\n\n![[Att/p.jpg]]\n");
        const msg: string = await call("create_attachment_upload", {
            path: "Att/p.jpg", overwrite: true, embed_in_note: "Daily/d.md",
        });
        const token = msg.match(/upload\/([A-Za-z0-9_-]{43})/)![1];
        const app = new Hono();
        mountAttachmentUpload(app, { registry, vault, onEmbed: (p, e) => embedInNote(vault, searchIndex, null, noteLinker("V"), p, e) });
        const res = await app.request(`${UPLOAD_ROUTE_PREFIX}${token}`, { method: "PUT", body: new Uint8Array([9, 9]), duplex: "half" } as RequestInit);
        assert.equal(res.status, 201);
        assert.equal((await res.json()).embedded_in, "Daily/d.md");
        assert.equal(notes.get("Daily/d.md"), "today\n\n![[Att/p.jpg]]\n");
    });

    it("still returns 201 with embed_error when the note vanished before the upload", async () => {
        const { call, notes, vault, searchIndex, registry, files } = toolSetup();
        notes.set("n.md", "x");
        const msg: string = await call("create_attachment_upload", { path: "p.png", embed_in_note: "n.md" });
        notes.delete("n.md");
        const token = msg.match(/upload\/([A-Za-z0-9_-]{43})/)![1];
        const app = new Hono();
        mountAttachmentUpload(app, { registry, vault, onEmbed: (p, e) => embedInNote(vault, searchIndex, null, noteLinker("V"), p, e) });
        const res = await app.request(`${UPLOAD_ROUTE_PREFIX}${token}`, { method: "PUT", body: new Uint8Array([1]), duplex: "half" } as RequestInit);
        assert.equal(res.status, 201);
        assert.match((await res.json()).embed_error, /Note not found/);
        assert.ok(files.has("p.png"));
    });
});
