import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import { Hono } from "hono";
import { mountOpenPage, obsidianLinkFromFragment, OPEN_PAGE_HTML } from "./open-page.js";
import { makeDeepLink, makeOpenPageLink } from "./deeplink.js";

const SCRIPT = /<script>([\s\S]*?)<\/script>/.exec(OPEN_PAGE_HTML)![1];
const STYLE = /<style>([\s\S]*?)<\/style>/.exec(OPEN_PAGE_HTML)![1];
const OBSIDIAN_OPEN = /^obsidian:\/\/open\?vault=[^&#]+&file=[^&#]*$/;

/** Run the page's own script against `hash`, with just the DOM it touches. */
function runPage(hash: string) {
    const elements: Record<string, { hidden: boolean; href?: string }> = {
        open: { hidden: true },
        link: { hidden: false },
        invalid: { hidden: true },
    };
    const replaced: string[] = [];
    runInNewContext(SCRIPT, {
        URLSearchParams,
        location: { hash, replace: (url: string) => replaced.push(url) },
        document: { getElementById: (id: string) => elements[id] },
    });
    return { replaced, href: elements.link.href, openShown: !elements.open.hidden, invalidShown: !elements.invalid.hidden };
}

const fragment = (link: string) => link.slice(link.indexOf("#"));

describe("obsidianLinkFromFragment", () => {
    it("builds the obsidian:// link makeDeepLink would", () => {
        for (const [vault, path] of [
            ["V", "A/B"],
            ["My Vault", "folder/sub folder/note.md"],
            ["Café", "日本語/ノート.md"],
            ["V", "a+b & c=d#e?.md"],
            ["V", "100%/x.md"],
            ["V", ""],
        ]) {
            const link = obsidianLinkFromFragment(fragment(makeOpenPageLink("https://x/open", vault, path)));
            assert.equal(link, makeDeepLink(vault, path), `${vault} ${path}`);
        }
    });

    it("reads only vault and file", () => {
        assert.equal(obsidianLinkFromFragment("#vault=x&file=y&action=new&content=z"), "obsidian://open?vault=x&file=y");
        assert.equal(obsidianLinkFromFragment("#action=new&vault=x&file=y"), "obsidian://open?vault=x&file=y");
        assert.equal(obsidianLinkFromFragment("#vault=x&vault=other&file=y"), "obsidian://open?vault=x&file=y");
    });

    it("re-encodes values, so they stay inside their parameter", () => {
        assert.equal(obsidianLinkFromFragment("#vault=x&file=..%2F..%2Fetc"), "obsidian://open?vault=x&file=..%2F..%2Fetc");
        assert.equal(obsidianLinkFromFragment("#vault=x&file=a%26action%3Dnew"), "obsidian://open?vault=x&file=a%26action%3Dnew");
        // Double encoded: decoded once, so Obsidian gets the same literal text.
        assert.equal(obsidianLinkFromFragment("#vault=x&file=a%252F"), "obsidian://open?vault=x&file=a%252F");
        assert.equal(obsidianLinkFromFragment("#vault=x&file=%E6%97%A5"), "obsidian://open?vault=x&file=%E6%97%A5");
        assert.equal(obsidianLinkFromFragment("#vault=x&file=javascript:alert(1)"), "obsidian://open?vault=x&file=javascript%3Aalert(1)");
    });

    it("is null without a vault or a file", () => {
        for (const hash of ["", "#", "#javascript:alert(1)", "#https://evil.example", "#file=y", "#vault=&file=y", "#vault=x", "#uri=obsidian://new"]) {
            assert.equal(obsidianLinkFromFragment(hash), null, hash);
        }
    });

    it("never builds anything but an obsidian://open link", () => {
        const pieces = ["vault=", "file=", "&", "#", "%", "%25", "%26", "%3D", "=", "+", "javascript:", "obsidian://new?", "\u0000", "\u{1F600}", "%F0", "..", "/", "<script>", "\n"];
        for (let i = 0; i < 2000; i++) {
            let hash = "#";
            const n = 1 + ((i * 7) % 9);
            for (let j = 0; j < n; j++) hash += pieces[(i * 31 + j * 17 + ((i >> 3) ^ j)) % pieces.length];
            const link = obsidianLinkFromFragment(hash);
            assert.ok(link === null || OBSIDIAN_OPEN.test(link), `${JSON.stringify(hash)} → ${link}`);
        }
    });
});

describe("open page script", () => {
    it("jumps to the obsidian:// link and shows it as a fallback", () => {
        const page = runPage("#vault=V&file=A%2FB");
        assert.deepEqual(page.replaced, ["obsidian://open?vault=V&file=A%2FB"]);
        assert.equal(page.href, "obsidian://open?vault=V&file=A%2FB");
        assert.equal(page.openShown, true);
        assert.equal(page.invalidShown, false);
    });

    it("shows only the message for a fragment without a note", () => {
        for (const hash of ["", "#javascript:alert(1)", "#vault=x", "#file=y&action=new"]) {
            const page = runPage(hash);
            assert.deepEqual(page.replaced, [], hash);
            assert.equal(page.href, undefined, hash);
            assert.equal(page.openShown, false, hash);
            assert.equal(page.invalidShown, true, hash);
        }
    });

    it("runs the same function the tests check", () => {
        assert.ok(SCRIPT.startsWith(String(obsidianLinkFromFragment)));
    });

    it("writes nothing as HTML", () => {
        assert.doesNotMatch(SCRIPT, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|textContent/);
    });
});

describe("GET /open", () => {
    const app = new Hono();
    mountOpenPage(app);

    it("is the static page with a strict CSP that allows exactly its script and style", async () => {
        const resp = await app.request("/open");
        assert.equal(resp.status, 200);
        assert.match(resp.headers.get("content-type") ?? "", /^text\/html; charset=utf-8$/i);
        assert.equal(resp.headers.get("x-content-type-options"), "nosniff");
        assert.equal(resp.headers.get("referrer-policy"), "no-referrer");
        assert.equal(resp.headers.get("cache-control"), "public, max-age=3600");
        const hash = (s: string) => `'sha256-${createHash("sha256").update(s).digest("base64")}'`;
        assert.equal(
            resp.headers.get("content-security-policy"),
            `default-src 'none'; script-src ${hash(SCRIPT)}; style-src ${hash(STYLE)}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        );
        assert.equal(await resp.text(), OPEN_PAGE_HTML);
    });

    it("reflects nothing from the request", async () => {
        const hostile = "/open?vault=%3Cscript%3Ealert(1)%3C/script%3E&file=%22onmouseover%3D&x=EVIL_MARKER#vault=x";
        const resp = await app.request(hostile, { headers: { Referer: "https://EVIL_REFERER.example", "X-Forwarded-Host": "EVIL_HOST" } });
        const body = await resp.text();
        assert.equal(body, OPEN_PAGE_HTML);
        for (const marker of ["EVIL", "alert(1)", "onmouseover"]) assert.ok(!body.includes(marker), marker);
    });
});
