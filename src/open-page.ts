/**
 * The `/open` page note links point to when they use https (see deeplink.ts).
 *
 * Claude's apps don't make obsidian:// links clickable, so tools link to
 * `<BASE_URL>/open#vault=<name>&file=<path>` and this page sends the browser
 * on to `obsidian://open?vault=<name>&file=<path>`. The page is static and
 * public, in every mode: it serves no vault data, and the note's name stays
 * in the fragment, which browsers never send to the server.
 *
 * Its script reads only `vault` and `file` and builds nothing but an
 * obsidian://open link from them, so it can't be used as an open redirect or
 * to start other Obsidian actions. The values are never written into the page
 * as HTML: the link goes in through `href` only. The CSP allows just this
 * script and style, by hash.
 */

import { createHash } from "crypto";
import type { Hono } from "hono";
import { OPEN_PAGE_PATH } from "./deeplink.js";

/**
 * The obsidian:// link for a `/open` fragment, or null when it doesn't name a
 * vault and a file. The page runs this function's own source, so keep it to
 * plain JavaScript a browser runs as is: no imports, no helpers from outside.
 */
export function obsidianLinkFromFragment(hash: string): string | null {
    const params = new URLSearchParams(hash.charAt(0) === "#" ? hash.slice(1) : hash);
    const vault = params.get("vault");
    const file = params.get("file");
    if (!vault || file === null) return null;
    return "obsidian://open?vault=" + encodeURIComponent(vault) + "&file=" + encodeURIComponent(file);
}

const SCRIPT = `${String(obsidianLinkFromFragment)}
const link = obsidianLinkFromFragment(location.hash);
if (link) {
    document.getElementById("link").href = link;
    document.getElementById("open").hidden = false;
    location.replace(link);
} else {
    document.getElementById("invalid").hidden = false;
}`;

const STYLE = `body { font-family: system-ui; max-width: 400px; margin: 80px auto; padding: 0 20px; }
h1 { font-size: 1.3em; }
a { display: inline-block; padding: 10px 20px; border-radius: 6px; background: #7c3aed; color: #fff; text-decoration: none; }`;

const sha256 = (s: string) => `'sha256-${createHash("sha256").update(s, "utf8").digest("base64")}'`;

export const OPEN_PAGE_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Open in Obsidian</title>
<style>${STYLE}</style></head>
<body>
  <h1>Obsidian Sync MCP</h1>
  <div id="open" hidden><p>Opening the note in Obsidian. If nothing happens:</p><p><a id="link">Open in Obsidian</a></p></div>
  <p id="invalid" hidden>This link doesn't say which note to open.</p>
  <noscript><p>Turn on JavaScript to open the note in Obsidian.</p></noscript>
  <script>${SCRIPT}</script>
</body></html>`;

export const OPEN_PAGE_HEADERS: Readonly<Record<string, string>> = {
    "Content-Security-Policy": `default-src 'none'; script-src ${sha256(SCRIPT)}; style-src ${sha256(STYLE)}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "public, max-age=3600",
};

/** Serve the page at /open. It takes no input from the request. */
export function mountOpenPage(app: Hono): void {
    app.get(OPEN_PAGE_PATH, (c) => c.html(OPEN_PAGE_HTML, 200, { ...OPEN_PAGE_HEADERS }));
}
