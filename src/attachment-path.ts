/**
 * Validation for attachment paths (images, PDFs, audio, video).
 *
 * Attachments get the same shape rules as notes (see note-path.ts) — no `..`,
 * no `:`, no dot-folders — so they cannot reach LiveSync control documents or
 * `.obsidian/`. On top of that the extension must be on an allowlist of binary
 * media types Obsidian can embed. Text-like formats (`.md`, `.svg`, `.html`,
 * `.js`, `.json`, `.css`, `.canvas`, ...) are never attachments: they are
 * either notes, executable in Obsidian, or stored by LiveSync as plain text.
 */

import { validateVaultPathShape, vaultPathShapeProblem } from "./note-path.js";

/** Binary formats Obsidian embeds natively. SVG is left out on purpose: it is text and can carry script. */
export const SUPPORTED_ATTACHMENT_EXTENSIONS: readonly string[] = [
    // images
    "avif", "bmp", "gif", "jpeg", "jpg", "png", "webp",
    // audio
    "flac", "m4a", "mp3", "ogg", "wav", "3gp",
    // video
    "mkv", "mov", "mp4", "ogv", "webm",
    // documents
    "pdf",
];

/** Media type of each supported extension, sent when an attachment is read. */
export const ATTACHMENT_MIME_TYPES: Readonly<Record<string, string>> = {
    avif: "image/avif", bmp: "image/bmp", gif: "image/gif", jpeg: "image/jpeg", jpg: "image/jpeg", png: "image/png", webp: "image/webp",
    flac: "audio/flac", m4a: "audio/mp4", mp3: "audio/mpeg", ogg: "audio/ogg", wav: "audio/wav", "3gp": "video/3gpp",
    mkv: "video/x-matroska", mov: "video/quicktime", mp4: "video/mp4", ogv: "video/ogg", webm: "video/webm",
    pdf: "application/pdf",
};

/**
 * Parse ATTACHMENT_EXTENSIONS into an allowlist. Unset means every supported
 * extension. The variable can only narrow the list: an unsupported entry is an
 * error rather than a silent widening of what may be written.
 */
export function parseAttachmentExtensions(raw: string | undefined): Set<string> {
    if (raw === undefined || raw.trim() === "") return new Set(SUPPORTED_ATTACHMENT_EXTENSIONS);
    const requested = raw
        .split(",")
        .map((e) => e.trim().toLowerCase().replace(/^\./, ""))
        .filter(Boolean);
    const unsupported = requested.filter((e) => !SUPPORTED_ATTACHMENT_EXTENSIONS.includes(e));
    if (unsupported.length > 0) {
        throw new Error(
            `ATTACHMENT_EXTENSIONS contains unsupported extensions: ${unsupported.join(", ")}. ` +
            `Supported: ${SUPPORTED_ATTACHMENT_EXTENSIONS.join(", ")}.`,
        );
    }
    return new Set(requested);
}

/** Lowercased extension without the dot, or "" when there is none. */
export function attachmentExtension(path: string): string {
    const name = path.split(/[/\\]/).pop() ?? "";
    const dot = name.lastIndexOf(".");
    return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

const SUPPORTED = new Set(SUPPORTED_ATTACHMENT_EXTENSIONS);

export function validateAttachmentPath(path: string, allowed: ReadonlySet<string> = SUPPORTED): void {
    validateVaultPathShape(path, "attachment");
    const ext = attachmentExtension(path);
    if (!ext || !allowed.has(ext)) {
        throw new Error(
            `Invalid attachment path: extension must be one of ${[...allowed].sort().join(", ")}`,
        );
    }
}

/** Boolean form of validateAttachmentPath. Doesn't throw: link parsing calls it for every link target. */
export function isValidAttachmentPath(path: string, allowed: ReadonlySet<string> = SUPPORTED): boolean {
    const ext = attachmentExtension(path);
    return !!ext && allowed.has(ext) && vaultPathShapeProblem(path) === null;
}
