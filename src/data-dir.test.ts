import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { dataDirectories } from "./data-dir.js";

describe("dataDirectories", () => {
    it("uses DATA_DIR, then HOME, then USERPROFILE", () => {
        assert.deepEqual(dataDirectories({ DATA_DIR: "/data", HOME: "/home/u" }), { base: "/data", forPlugins: "/data" });
        assert.deepEqual(dataDirectories({ HOME: "/home/u", USERPROFILE: "/win/u" }), { base: join("/home/u", ".obsidian-mcp"), forPlugins: join("/home/u", ".obsidian-mcp") });
        assert.deepEqual(dataDirectories({ USERPROFILE: "/win/u" }), { base: join("/win/u", ".obsidian-mcp"), forPlugins: join("/win/u", ".obsidian-mcp") });
    });

    it("falls back to /tmp with nothing set, and gives plugins no default directory there", () => {
        assert.deepEqual(dataDirectories({}), { base: join("/tmp", ".obsidian-mcp"), forPlugins: null });
    });

    it("treats an empty DATA_DIR, HOME or USERPROFILE as unset, never as the working directory", () => {
        assert.deepEqual(dataDirectories({ DATA_DIR: "", HOME: "", USERPROFILE: "" }), { base: join("/tmp", ".obsidian-mcp"), forPlugins: null });
        assert.deepEqual(dataDirectories({ HOME: "", USERPROFILE: "/win/u" }), { base: join("/win/u", ".obsidian-mcp"), forPlugins: join("/win/u", ".obsidian-mcp") });
        assert.deepEqual(dataDirectories({ DATA_DIR: "", HOME: "/home/u" }), { base: join("/home/u", ".obsidian-mcp"), forPlugins: join("/home/u", ".obsidian-mcp") });
    });
});
