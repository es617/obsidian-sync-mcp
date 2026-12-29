/**
 * Links from tool results to notes.
 *
 * `obsidian://open?vault=<name>&file=<path>` opens a note on Mac and iOS, but
 * Claude's apps (web, desktop, iOS) show custom-scheme links as plain text.
 * When BASE_URL is a public https URL, tools link to this server's static
 * `/open` page instead (see open-page.ts), with the same two values in the
 * fragment: `<BASE_URL>/open#vault=<name>&file=<path>`. The page builds the
 * obsidian:// link in the browser, so note names never reach the server.
 */

/** Builds the link a tool result shows for a note. */
export type NoteLink = (notePath: string) => string;

/** NOTE_LINKS: `auto` (the default) picks `https` when BASE_URL is a public https URL. */
export type NoteLinkSetting = "auto" | "https" | "obsidian";

/** Path of the redirect page, under BASE_URL. */
export const OPEN_PAGE_PATH = "/open";

// URL.hostname keeps the brackets of an IPv6 address.
const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

function linkQuery(vaultName: string, notePath: string): string {
    const cleanPath = notePath.replace(/\.md$/, "");
    return `vault=${encodeURIComponent(vaultName)}&file=${encodeURIComponent(cleanPath)}`;
}

/** obsidian://open?vault=<name>&file=<path>, without the path's `.md`. */
export function makeDeepLink(vaultName: string, notePath: string): string {
    return `obsidian://open?${linkQuery(vaultName, notePath)}`;
}

/** `openPage`#vault=<name>&file=<path>, the https form of makeDeepLink. */
export function makeOpenPageLink(openPage: string, vaultName: string, notePath: string): string {
    return `${openPage}#${linkQuery(vaultName, notePath)}`;
}

/** Links through `openPage` (BASE_URL + /open) when given, obsidian:// otherwise. */
export function noteLinker(vaultName: string, openPage?: string): NoteLink {
    return openPage
        ? (notePath) => makeOpenPageLink(openPage, vaultName, notePath)
        : (notePath) => makeDeepLink(vaultName, notePath);
}

export function parseNoteLinks(raw: string | undefined): NoteLinkSetting {
    const value = (raw ?? "").trim().toLowerCase();
    if (value === "" || value === "auto") return "auto";
    if (value === "https" || value === "obsidian") return value;
    throw new Error(`NOTE_LINKS must be "auto", "https" or "obsidian" (got "${raw}").`);
}

/** True for an https URL whose host isn't localhost, a *.localhost name or a loopback address. */
export function isPublicHttpsUrl(url: string): boolean {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return false;
    }
    const host = parsed.hostname.toLowerCase();
    return parsed.protocol === "https:" && !LOCAL_HOSTNAMES.has(host) && !host.endsWith(".localhost");
}

/**
 * The open page URL tools link through, or undefined for obsidian:// links.
 * `baseUrl` is BASE_URL without trailing slashes, undefined when it isn't set.
 * `https` takes BASE_URL as given, plain http included (e.g. on a private
 * network), and refuses to start without one.
 */
export function resolveOpenPage(setting: NoteLinkSetting, baseUrl: string | undefined): string | undefined {
    if (setting === "obsidian") return undefined;
    if (setting === "auto") return baseUrl && isPublicHttpsUrl(baseUrl) ? baseUrl + OPEN_PAGE_PATH : undefined;
    if (!baseUrl) throw new Error("NOTE_LINKS=https needs BASE_URL, the URL clients reach this server at.");
    let protocol = "";
    try {
        protocol = new URL(baseUrl).protocol;
    } catch {
        // Not a URL: refused below.
    }
    if (protocol !== "https:" && protocol !== "http:") {
        throw new Error(`NOTE_LINKS=https needs BASE_URL to be an http(s) URL (got "${baseUrl}").`);
    }
    return baseUrl + OPEN_PAGE_PATH;
}
