import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { createHash } from "crypto";
import { tmpdir } from "os";
import { join } from "path";
import { SearchIndex, snippetAround } from "./search.js";
import { PARSER_VERSION } from "./parse.js";

let tmpDir: string;

before(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "search-test-"));
});

after(async () => {
    await rm(tmpDir, { recursive: true, force: true });
});

describe("SearchIndex", () => {
    it("tracks size correctly", () => {
        const idx = new SearchIndex();
        assert.equal(idx.size, 0);
        idx.update("a.md", "content");
        assert.equal(idx.size, 1);
        idx.update("b.md", "content");
        assert.equal(idx.size, 2);
        idx.remove("a.md");
        assert.equal(idx.size, 1);
    });

    it("stores and retrieves mtimes", () => {
        const idx = new SearchIndex();
        idx.update("note.md", "content", 1234567890);
        const notes = idx.listWithMtime();
        assert.equal(notes.length, 1);
        assert.equal(notes[0].mtime, 1234567890);
    });

    it("excludes non-note paths from listings (GHSA-hfcr-mrh3-c584 defense-in-depth)", () => {
        const idx = new SearchIndex();
        idx.update("good.md", "x", 1);
        idx.update(".obsidian/plugins/x.md", "x", 2);
        idx.update("redflag2.md", "x", 3);
        idx.update("ix:internal.md", "x", 4);
        assert.deepEqual(idx.listWithMtime().map((n) => n.path), ["good.md"]);
    });

    it("extracts and retrieves tags from content", () => {
        const idx = new SearchIndex();
        idx.update("tagged.md", "---\ntags: [project, urgent]\n---\n\nSome #inline content", 100);
        const tags = idx.getTags("tagged.md");
        assert.ok(tags.includes("project"));
        assert.ok(tags.includes("urgent"));
        assert.ok(tags.includes("inline"));
    });

    it("lists all tags with counts", () => {
        const idx = new SearchIndex();
        idx.update("a.md", "---\ntags: [project, urgent]\n---\n", 100);
        idx.update("b.md", "---\ntags: [project]\n---\n", 200);
        idx.update("c.md", "No tags here", 300);
        const allTags = idx.listAllTags();
        assert.equal(allTags[0].tag, "project");
        assert.equal(allTags[0].count, 2);
        assert.equal(allTags[1].tag, "urgent");
        assert.equal(allTags[1].count, 1);
    });

    it("clears tags on remove", () => {
        const idx = new SearchIndex();
        idx.update("tagged.md", "---\ntags: [foo]\n---\n", 100);
        assert.deepEqual(idx.getTags("tagged.md"), ["foo"]);
        idx.remove("tagged.md");
        assert.deepEqual(idx.getTags("tagged.md"), []);
    });

    it("updates tags when content changes", () => {
        const idx = new SearchIndex();
        idx.update("note.md", "---\ntags: [old]\n---\n", 100);
        assert.deepEqual(idx.getTags("note.md"), ["old"]);
        idx.update("note.md", "---\ntags: [new]\n---\n", 200);
        assert.deepEqual(idx.getTags("note.md"), ["new"]);
    });

    it("a stale write cannot replace a newer one (watcher vs pre-search catch-up)", () => {
        const idx = new SearchIndex();
        // The watcher applies the newer revision first...
        idx.update("race.md", "---\ntags: [new]\n---\nnewer text", 200);
        // ...then a catch-up batch fetched earlier delivers the older one.
        idx.update("race.md", "---\ntags: [old]\n---\nolder text", 100);
        assert.equal(idx.getContent("race.md"), "---\ntags: [new]\n---\nnewer text");
        assert.equal(idx.getMtime("race.md"), 200);
        assert.deepEqual(idx.getTags("race.md"), ["new"]);
        assert.equal(idx.search({ terms: ["older text"] }).total, 0);
        // A duplicate of the recorded revision is skipped too; a newer one wins.
        idx.update("race.md", "same mtime, different text", 200);
        assert.equal(idx.getContent("race.md"), "---\ntags: [new]\n---\nnewer text");
        idx.update("race.md", "newest text", 300);
        assert.equal(idx.getContent("race.md"), "newest text");
        // A write without an mtime is not guarded; a removed note can come back with any mtime.
        idx.update("race.md", "no mtime");
        assert.equal(idx.getContent("race.md"), "no mtime");
        idx.remove("race.md");
        idx.update("race.md", "recreated", 50);
        assert.equal(idx.getContent("race.md"), "recreated");
    });

    it("mtimes loaded from disk without text do not block the startup rebuild", async () => {
        const dir = await mkdtemp(join(tmpdir(), "search-guard-"));
        try {
            const file = join(dir, "index.json");
            const first = new SearchIndex(file);
            first.update("kept.md", "text", 500);
            await first.saveToDisk();
            const second = new SearchIndex(file);
            await second.loadFromDisk();
            assert.equal(second.getContent("kept.md"), null);
            second.update("kept.md", "text", 500);
            assert.equal(second.getContent("kept.md"), "text");
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it("extracts outgoing links", () => {
        const idx = new SearchIndex();
        idx.update("a.md", "See [[b]] and [[folder/c]]", 100);
        assert.deepEqual(idx.getLinks("a.md"), ["b", "folder/c"]);
    });

    it("builds backlinks from wikilinks", () => {
        const idx = new SearchIndex();
        idx.update("a.md", "Links to [[b]]", 100);
        idx.update("c.md", "Also links to [[b]]", 200);
        const backlinks = idx.getBacklinks("b.md");
        assert.ok(backlinks.includes("a.md"));
        assert.ok(backlinks.includes("c.md"));
    });

    it("matches backlinks by filename without extension", () => {
        const idx = new SearchIndex();
        idx.update("a.md", "Links to [[Project X]]", 100);
        const backlinks = idx.getBacklinks("Project X.md");
        assert.deepEqual(backlinks, ["a.md"]);
    });

    it("matches backlinks by full path", () => {
        const idx = new SearchIndex();
        idx.update("a.md", "Links to [[projects/todo]]", 100);
        const backlinks = idx.getBacklinks("projects/todo.md");
        assert.deepEqual(backlinks, ["a.md"]);
    });

    it("clears backlinks when source is removed", () => {
        const idx = new SearchIndex();
        idx.update("a.md", "Links to [[b]]", 100);
        assert.deepEqual(idx.getBacklinks("b.md"), ["a.md"]);
        idx.remove("a.md");
        assert.deepEqual(idx.getBacklinks("b.md"), []);
    });

    it("matches backlinks case-insensitively", () => {
        const idx = new SearchIndex();
        idx.update("a.md", "Links to [[welcome]]", 100);
        const backlinks = idx.getBacklinks("Welcome.md");
        assert.deepEqual(backlinks, ["a.md"]);
    });

    it("updates backlinks when source content changes", () => {
        const idx = new SearchIndex();
        idx.update("a.md", "Links to [[b]]", 100);
        assert.deepEqual(idx.getBacklinks("b.md"), ["a.md"]);
        idx.update("a.md", "Now links to [[c]]", 200);
        assert.deepEqual(idx.getBacklinks("b.md"), []);
        assert.deepEqual(idx.getBacklinks("c.md"), ["a.md"]);
    });
});

describe("SearchIndex persistence", () => {
    it("drops entries saved under a path the path check now refuses (backslash keys)", async () => {
        // Older versions on Windows indexed local notes as 'sub\\old.md'; the
        // listings and the startup prune no longer see such keys, so loading
        // them would leave ghosts next to the 'sub/old.md' re-index.
        const path = join(tmpDir, "index-backslash.json");
        await writeFile(path, JSON.stringify({
            mtimes: { "sub\\old.md": 1, "sub/ok.md": 2 },
            tags: { "sub\\old.md": ["ghost"], "sub/ok.md": ["real"] },
            links: { "sub\\old.md": ["target"], "sub/ok.md": ["target"] },
            attachments: { "img\\x.png": [1, 1], "img/y.png": [1, 1] },
        }));
        const idx = new SearchIndex(path);
        await idx.loadFromDisk();
        assert.deepEqual(idx.listWithMtime().map((n) => n.path), ["sub/ok.md"]);
        assert.deepEqual(idx.listAllTags().map((t) => t.tag), ["real"]);
        assert.deepEqual(idx.getBacklinks("target.md"), ["sub/ok.md"]);
        assert.deepEqual(idx.listAttachments().map((a) => a.path), ["img/y.png"]);
    });

    it("saves and loads mtimes and tags from disk", async () => {
        const path = join(tmpDir, "index.json");

        const idx1 = new SearchIndex(path);
        idx1.update("note1.md", "---\ntags: [foo]\n---\nHello world", 100);
        idx1.update("note2.md", "Goodbye world, see [[note1]]", 200);
        await idx1.saveToDisk();

        const idx2 = new SearchIndex(path);
        const loaded = await idx2.loadFromDisk();
        assert.ok(loaded);
        assert.equal(idx2.size, 2);

        const notes = idx2.listWithMtime();
        assert.equal(notes.length, 2);
        assert.ok(notes.some((n) => n.path === "note1.md" && n.mtime === 100));
        assert.ok(notes.some((n) => n.path === "note2.md" && n.mtime === 200));

        assert.deepEqual(idx2.getTags("note1.md"), ["foo"]);
        assert.deepEqual(idx2.getTags("note2.md"), []);

        // Backlinks survive persistence
        assert.deepEqual(idx2.getBacklinks("note1.md"), ["note2.md"]);

        // Metadata survives persistence (no FlexSearch)
    });

    it("saves and loads encrypted when passphrase set", async () => {
        const path = join(tmpDir, "encrypted-index.json");

        const idx1 = new SearchIndex(path, "mypassphrase");
        idx1.update("secret.md", "classified content", 999);
        await idx1.saveToDisk();

        // Verify file is not plaintext
        const { readFile } = await import("fs/promises");
        const raw = await readFile(path, "utf-8");
        assert.ok(!raw.includes("secret.md"));
        assert.ok(!raw.includes("classified"));

        const idx2 = new SearchIndex(path, "mypassphrase");
        const loaded = await idx2.loadFromDisk();
        assert.ok(loaded);
        assert.equal(idx2.size, 1);
    });

    it("returns false when no persisted index exists", async () => {
        const idx = new SearchIndex(join(tmpDir, "nonexistent.json"));
        assert.equal(await idx.loadFromDisk(), false);
    });

    it("returns false when no persist path configured", async () => {
        const idx = new SearchIndex();
        assert.equal(await idx.loadFromDisk(), false);
    });

    describe("reusing saved metadata", () => {
        const text = "---\ntags: [real]\n---\nBody";
        const hash = createHash("sha1").update(text).digest("base64");
        const saved = (parser: string) => JSON.stringify({
            mtimes: { "n.md": 1 }, tags: { "n.md": ["saved"] }, links: {},
            parser, hashes: { "n.md": hash }, titles: {},
        });

        it("keeps the saved tags, links and title of a note whose text is unchanged", async () => {
            const path = join(tmpDir, "reuse.json");
            await writeFile(path, saved(PARSER_VERSION));
            const idx = new SearchIndex(path);
            await idx.loadFromDisk();
            idx.update("n.md", text, 2);
            assert.deepEqual(idx.getTags("n.md"), ["saved"], "not parsed again");
            idx.update("n.md", text + " #edited", 3);
            assert.deepEqual(idx.getTags("n.md").sort(), ["edited", "real"]);
        });

        it("parses again when the metadata was saved by another parser version", async () => {
            const path = join(tmpDir, "reparse.json");
            await writeFile(path, saved("an older parser"));
            const idx = new SearchIndex(path);
            await idx.loadFromDisk();
            idx.update("n.md", text, 2);
            assert.deepEqual(idx.getTags("n.md"), ["real"]);
        });

        it("saves what it needs to skip parsing after a restart", async () => {
            const path = join(tmpDir, "roundtrip.json");
            const first = new SearchIndex(path);
            first.update("t.md", "---\ntitle: Kanban board\n---\n[[Other]] #x", 1);
            await first.saveToDisk();
            const second = new SearchIndex(path);
            await second.loadFromDisk();
            second.update("t.md", "---\ntitle: Kanban board\n---\n[[Other]] #x", 1);
            assert.deepEqual(second.getTags("t.md"), ["x"]);
            assert.deepEqual(second.getBacklinks("Other"), ["t.md"]);
            assert.equal(second.search({ terms: ["kanban"] }).hits[0]?.nameHit, true, "title kept");
        });
    });
});

describe("SearchIndex content search (search_notes)", () => {
    function seeded(): SearchIndex {
        const idx = new SearchIndex();
        idx.update("marvin/labels.md", "---\ntags: [marvin]\n---\nEn kategori får sin label bara genom drag i appens Kanban-vy.", 200);
        idx.update("uppdrag/fix.md", "Labels på kategori sätts via update_category_or_project.\nKanban nämns också.", 300);
        idx.update("daily/plain.md", "Nothing of interest here.", 100);
        idx.update("notes/attachment.txt", "kanban in a non-markdown file", 400);
        return idx;
    }

    it("keeps content per path and drops it on remove", () => {
        const idx = seeded();
        assert.equal(idx.contentCount, 4);
        assert.equal(idx.getContent("daily/plain.md"), "Nothing of interest here.");
        idx.remove("daily/plain.md");
        assert.equal(idx.contentCount, 3);
        assert.equal(idx.getContent("daily/plain.md"), null);
    });

    it("terms are OR-combined, case-insensitive, ranked by distinct terms matched", () => {
        const { hits, total } = seeded().search({ terms: ["KANBAN", "labels på kategori"] });
        assert.equal(total, 2);
        assert.equal(hits[0].path, "uppdrag/fix.md");
        assert.equal(hits[0].matched, 2);
        assert.equal(hits[1].path, "marvin/labels.md");
        assert.equal(hits[1].matched, 1);
    });

    it("a term may contain spaces and matches a phrase in another word order only if present", () => {
        const { total } = seeded().search({ terms: ["drag i kanban"] });
        assert.equal(total, 0, "phrase with different word order does not match");
        assert.equal(seeded().search({ terms: ["drag i appens kanban"] }).total, 1);
    });

    it("term matching is case-insensitive for non-ASCII letters", () => {
        const { hits } = seeded().search({ terms: ["KATEGORI FÅR"] });
        assert.deepEqual(hits.map((h) => h.path), ["marvin/labels.md"]);
    });

    it("only markdown notes are searched", () => {
        const { hits } = seeded().search({ terms: ["non-markdown"] });
        assert.equal(hits.length, 0);
    });

    it("filters by folder, tag and modifiedAfter", () => {
        assert.deepEqual(seeded().search({ terms: ["kanban"], folder: "uppdrag" }).hits.map((h) => h.path), ["uppdrag/fix.md"]);
        assert.deepEqual(seeded().search({ terms: ["kanban"], tag: "marvin" }).hits.map((h) => h.path), ["marvin/labels.md"]);
        assert.deepEqual(seeded().search({ terms: ["kanban"], modifiedAfter: 250 }).hits.map((h) => h.path), ["uppdrag/fix.md"]);
    });

    it("limits hits but reports the total", () => {
        const { hits, total } = seeded().search({ terms: ["kanban"], limit: 1 });
        assert.equal(hits.length, 1);
        assert.equal(total, 2);
    });

    it("snippet is one collapsed line around the first match", () => {
        const { hits } = seeded().search({ terms: ["update_category"] });
        assert.equal(hits[0].snippet, "Labels på kategori sätts via update_category_or_project. Kanban nämns också.");
        assert.ok(!hits[0].snippet.includes("\n"));
    });

    it("snippetAround marks cut ends with an ellipsis", () => {
        const text = "a".repeat(200) + "MATCH" + "b".repeat(200);
        const s = snippetAround(text, 200, 5, 10);
        assert.equal(s, "…" + "a".repeat(10) + "MATCH" + "b".repeat(10) + "…");
    });

    it("state starts building and clear() resets it", () => {
        const idx = new SearchIndex();
        assert.equal(idx.state, "building");
        idx.state = "ready";
        idx.update("a.md", "x");
        idx.clear();
        assert.equal(idx.state, "building");
        assert.equal(idx.contentCount, 0);
    });
    it("searches path and frontmatter title first and ranks such hits on top", () => {
        const idx = seeded();
        idx.update("MCP TEST/MCP TEST.md", "2026-09-20 16:02", 50);
        idx.update("notes/titled.md", "---\ntitle: Kanban board setup\n---\nBody without the word.", 60);
        const { hits, total } = idx.search({ terms: ["kanban"] });
        assert.equal(total, 3);
        assert.ok(hits[0].nameHit, "name hit first");
        assert.ok(!hits[1].nameHit && !hits[2].nameHit, "content-only hits after");
        // marvin/labels.md matches "kanban" only in its body; the title hit and the path-free body hit are ranked by nameHit
        assert.equal(hits[0].path, "notes/titled.md");
        assert.ok(hits[0].snippet.includes("Kanban board setup"), "the title sits in the frontmatter, so the content snippet shows it");
        const byPath = idx.search({ terms: ["mcp test"] });
        assert.equal(byPath.total, 1);
        assert.equal(byPath.hits[0].path, "MCP TEST/MCP TEST.md");
        assert.equal(byPath.hits[0].nameHit, true);
        assert.equal(byPath.hits[0].snippet, "", "name-only hit carries no content snippet");
        const titled = idx.search({ terms: ["board setup"] });
        assert.equal(titled.hits[0].path, "notes/titled.md");
        assert.equal(titled.hits[0].nameHit, true);
    });

    it("a term is applied to path/title as well", () => {
        const idx = seeded();
        idx.update("MCP TEST/MCP TEST.md", "nothing", 50);
        const { hits } = idx.search({ terms: ["mcp test/"] });
        assert.deepEqual(hits.map((h) => h.path), ["MCP TEST/MCP TEST.md"]);
        assert.equal(hits[0].nameHit, true);
    });

    it("a term counts once even when it hits both name and content", () => {
        const idx = new SearchIndex();
        idx.update("kanban/kanban.md", "kanban kanban", 1);
        const { hits } = idx.search({ terms: ["kanban"] });
        assert.equal(hits[0].matched, 1);
        assert.equal(hits[0].nameHit, true);
        assert.ok(hits[0].snippet.includes("kanban"));
    });
});

describe("SearchIndex attachments", () => {
    it("persists attachments (encrypted) and reloads them, and old files without them still load", async () => {
        const dir = await mkdtemp(join(tmpdir(), "search-att-"));
        try {
            const path = join(dir, "idx.json");
            const a = new SearchIndex(path, "pass");
            a.update("n.md", "![[shot.png]]", 1);
            a.updateAttachment("Attachments/shot.png", 1234, 99);
            await a.saveToDisk();
            const b = new SearchIndex(path, "pass");
            await b.loadFromDisk();
            assert.deepEqual(b.listAttachments(), [{ path: "Attachments/shot.png", size: 1234, mtime: 99 }]);

            // A file written before attachments existed has no `attachments` key.
            const { writeFile } = await import("fs/promises");
            const legacy = join(dir, "legacy.json");
            await writeFile(legacy, JSON.stringify({ mtimes: { "n.md": 1 }, tags: {}, links: {}, since: "5" }));
            const c = new SearchIndex(legacy);
            assert.equal(await c.loadFromDisk(), true);
            assert.equal(c.attachmentCount, 0);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it("lists by folder, and replace/clear reset the table", () => {
        const idx = new SearchIndex();
        idx.updateAttachment("A/x.png", 1, 1);
        idx.updateAttachment("A-other/y.png", 2, 2);
        idx.updateAttachment("B/z.pdf", 3, 3);
        assert.deepEqual(idx.listAttachments("A").map((a) => a.path), ["A/x.png"], "folder-boundary aware");
        idx.removeAttachment("A/x.png");
        assert.equal(idx.attachmentCount, 2);
        idx.replaceAttachments([{ path: "C/c.png", size: 1, mtime: 1 }]);
        assert.deepEqual(idx.listAttachments().map((a) => a.path), ["C/c.png"]);
        idx.clear();
        assert.equal(idx.attachmentCount, 0);
    });

    it("matches references by file name, case-insensitively, from wikilinks and markdown links", () => {
        const idx = new SearchIndex();
        idx.update("a.md", "![[Shot.PNG|300]]");
        idx.update("b.md", "![](../Attachments/shot.png)");
        idx.update("c.md", "[[unrelated]]");
        assert.deepEqual(idx.getAttachmentReferences("Attachments/shot.png"), ["a.md", "b.md"]);
        assert.deepEqual(idx.getAttachmentReferences("Elsewhere/other.png"), []);
        idx.remove("a.md");
        assert.deepEqual(idx.getAttachmentReferences("Attachments/shot.png"), ["b.md"], "follows note removal");
    });

    it("counts embeds with a #page or #t anchor as references to the file", () => {
        const idx = new SearchIndex();
        idx.update("a.md", "![[paper.pdf#page=2]]");
        idx.update("b.md", "![](Attachments/paper.pdf#page=5)");
        idx.update("c.md", "![[clip.mp4#t=10]]");
        assert.deepEqual(idx.getAttachmentReferences("Attachments/paper.pdf"), ["a.md", "b.md"]);
        assert.deepEqual(idx.getAttachmentReferences("media/clip.mp4"), ["c.md"]);
    });

    it("counts [[Note#Heading]] and [x](Note.md#Heading) as backlinks to the note", () => {
        const idx = new SearchIndex();
        idx.update("a.md", "See [[b#Section]] and [[b#^block|here]]");
        idx.update("c.md", "See [b](b.md#Section)");
        assert.deepEqual(idx.getBacklinks("b.md"), ["a.md", "c.md"]);
    });
});
