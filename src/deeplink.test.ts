import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isPublicHttpsUrl, makeDeepLink, makeOpenPageLink, noteLinker, parseNoteLinks, resolveOpenPage } from "./deeplink.js";

describe("makeDeepLink", () => {
    it("strips .md extension from path", () => {
        assert.equal(
            makeDeepLink("MyVault", "notes/hello.md"),
            "obsidian://open?vault=MyVault&file=notes%2Fhello",
        );
    });

    it("handles path without .md extension", () => {
        assert.equal(
            makeDeepLink("MyVault", "notes/hello"),
            "obsidian://open?vault=MyVault&file=notes%2Fhello",
        );
    });

    it("encodes spaces in vault name", () => {
        assert.equal(
            makeDeepLink("My Vault", "note.md"),
            "obsidian://open?vault=My%20Vault&file=note",
        );
    });

    it("encodes spaces and slashes in path", () => {
        assert.equal(
            makeDeepLink("V", "folder/sub folder/note.md"),
            "obsidian://open?vault=V&file=folder%2Fsub%20folder%2Fnote",
        );
    });

    it("handles empty path", () => {
        assert.equal(makeDeepLink("V", ""), "obsidian://open?vault=V&file=");
    });

    it("only strips trailing .md, not mid-path", () => {
        assert.equal(
            makeDeepLink("V", "my.md.backup/note.md"),
            "obsidian://open?vault=V&file=my.md.backup%2Fnote",
        );
    });
});

describe("makeOpenPageLink / noteLinker", () => {
    it("puts the same encoded values in the fragment of the open page", () => {
        assert.equal(
            makeOpenPageLink("https://example.com/open", "My Vault", "a/b c.md"),
            "https://example.com/open#vault=My%20Vault&file=a%2Fb%20c",
        );
    });

    it("encodes characters that mean something in a fragment or query", () => {
        assert.equal(
            makeOpenPageLink("https://example.com/open", "V&x=1", "a#b?c=d&action=new+%.md"),
            "https://example.com/open#vault=V%26x%3D1&file=a%23b%3Fc%3Dd%26action%3Dnew%2B%25",
        );
    });

    it("links through the open page when given one, obsidian:// otherwise", () => {
        assert.equal(noteLinker("V", "https://example.com/mcp-prefix/open")("n.md"), "https://example.com/mcp-prefix/open#vault=V&file=n");
        assert.equal(noteLinker("V")("n.md"), makeDeepLink("V", "n.md"));
    });
});

describe("parseNoteLinks", () => {
    it("defaults to auto", () => {
        assert.equal(parseNoteLinks(undefined), "auto");
        assert.equal(parseNoteLinks(""), "auto");
        assert.equal(parseNoteLinks(" Auto "), "auto");
    });

    it("accepts https and obsidian in any case", () => {
        assert.equal(parseNoteLinks("HTTPS"), "https");
        assert.equal(parseNoteLinks("obsidian"), "obsidian");
    });

    it("refuses anything else", () => {
        for (const raw of ["http", "true", "obsidian://", "on"]) {
            assert.throws(() => parseNoteLinks(raw), { message: `NOTE_LINKS must be "auto", "https" or "obsidian" (got "${raw}").` });
        }
    });
});

describe("resolveOpenPage", () => {
    it("auto: https links for a public https BASE_URL", () => {
        assert.equal(resolveOpenPage("auto", "https://notes.example.com"), "https://notes.example.com/open");
        assert.equal(resolveOpenPage("auto", "https://example.com:8443/mcp-server"), "https://example.com:8443/mcp-server/open");
        assert.equal(resolveOpenPage("auto", "https://192.168.1.5"), "https://192.168.1.5/open");
    });

    it("auto: obsidian:// for an unset, http, local or invalid BASE_URL", () => {
        for (const baseUrl of [
            undefined,
            "",
            "http://notes.example.com",
            "https://localhost",
            "https://LOCALHOST:8787",
            "https://127.0.0.1:8787",
            "https://[::1]:8787",
            "https://vault.localhost",
            "not a url",
        ]) {
            assert.equal(resolveOpenPage("auto", baseUrl), undefined, String(baseUrl));
        }
    });

    it("obsidian: never links through the page", () => {
        assert.equal(resolveOpenPage("obsidian", "https://notes.example.com"), undefined);
    });

    it("https: any http(s) BASE_URL, local and plain http included", () => {
        assert.equal(resolveOpenPage("https", "https://notes.example.com"), "https://notes.example.com/open");
        assert.equal(resolveOpenPage("https", "http://192.168.1.5:8787"), "http://192.168.1.5:8787/open");
        assert.equal(resolveOpenPage("https", "https://localhost:8787"), "https://localhost:8787/open");
    });

    it("https: refuses without an http(s) BASE_URL", () => {
        assert.throws(() => resolveOpenPage("https", undefined), /NOTE_LINKS=https needs BASE_URL/);
        assert.throws(() => resolveOpenPage("https", ""), /NOTE_LINKS=https needs BASE_URL/);
        assert.throws(() => resolveOpenPage("https", "notes.example.com"), { message: 'NOTE_LINKS=https needs BASE_URL to be an http(s) URL (got "notes.example.com").' });
        assert.throws(() => resolveOpenPage("https", "ftp://notes.example.com"), /an http\(s\) URL/);
    });
});

describe("isPublicHttpsUrl", () => {
    it("is false for anything but https to a non-local host", () => {
        assert.equal(isPublicHttpsUrl("https://example.com"), true);
        assert.equal(isPublicHttpsUrl("http://example.com"), false);
        assert.equal(isPublicHttpsUrl("https://a.b.localhost"), false);
        assert.equal(isPublicHttpsUrl("obsidian://open"), false);
    });
});
