/**
 * Append an attachment embed (`![[path]]`) to an existing note, so saving a
 * file and referencing it in a note is one tool call instead of two.
 *
 * Pure text helpers plus helpers that validate the target note before storing
 * the attachment (so a typo, forbidden folder, or unsafe filename doesn't leave
 * an orphaned file behind) and apply the edit through editNoteChecked (so
 * WRITE_FOLDERS/READ_FOLDERS permissions, CouchDB revision checks, retries,
 * and group commit all apply).
 */

import { z } from "zod";
import type { VaultBackend } from "./vault-backend.js";
import type { SearchIndex } from "./search.js";
import type { WriteScope } from "./write-scope.js";
import { refuseWrite } from "./vault-readscope.js";
import { isValidNotePath } from "./note-path.js";
import { makeDeepLink } from "./deeplink.js";
import { EditRefused, editNoteChecked } from "./tools.js";

/** Characters that break wikilink embed syntax (`![[path]]`); Obsidian warns about the same ones. */
const UNSAFE_EMBED_PATH = /[#^|[\]\r\n]/;

export interface EmbedRequest {
    note: string;
    /** Shown as an italic line under the embed, and searchable as note text. */
    caption?: string;
}

/** Zod fields shared by the tools that can embed what they save. */
export const embedParameters = {
    embed_in_note: z.string().optional().describe("Existing note to append ![[path]] to, e.g. 'Daily/2026-11-20.md'."),
    caption: z.string().max(500).optional().describe("Optional italic caption under the embed (searchable). Requires embed_in_note."),
};

export interface EmbedArgs {
    embed_in_note?: string;
    caption?: string;
}

/** Build an EmbedRequest from tool arguments, or an error message. Null request means "don't embed". */
export function parseEmbedArgs(args: EmbedArgs): { request: EmbedRequest | null; error?: string } {
    const { embed_in_note, caption } = args;
    if (!embed_in_note) {
        if (caption) {
            return { request: null, error: "caption only applies together with embed_in_note." };
        }
        return { request: null };
    }
    return { request: { note: embed_in_note, caption } };
}

/** `![[path]]`, optionally followed by an italic caption line. */
export function buildEmbed(path: string, { caption }: Pick<EmbedRequest, "caption"> = {}): string {
    const lines = [`![[${path}]]`];
    // A lone \r ends a line in Markdown too, so it would break out of the italic line.
    const cap = caption?.replace(/\s*(?:\r\n?|\n)\s*/g, " ").trim();
    // Escape markdown emphasis, wikilinks, HTML tags, code spans, backslashes,
    // and Obsidian %% comments while keeping ordinary punctuation searchable.
    if (cap) {
        const escaped = cap
            .replace(/([\\*_[\]<>`])/g, "\\$1")
            .replace(/%{2,}/g, (m) => m.replace(/%/g, "\\%"));
        lines.push(`*${escaped}*`);
    }
    return lines.join("\n");
}

/** Append `block` to `note` separated by a blank line. */
export function appendBlock(note: string, block: string): string {
    if (note.length === 0) return block + "\n";
    const sep = /\r?\n\r?\n$/.test(note) ? "" : /\r?\n$/.test(note) ? "\n" : "\n\n";
    return note + sep + block + "\n";
}

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** True if `note` already contains a wikilink embed for `attachmentPath`. */
export function hasEmbed(note: string, attachmentPath: string): boolean {
    return new RegExp(`!\\[\\[${escapeRegExp(attachmentPath)}(?:[|#][^\\]\\n]*)?\\]\\]`).test(note);
}

/** Check the attachment path and target note before anything is written. Returns an error message or null. */
export async function checkEmbedTarget(
    vault: VaultBackend,
    attachmentPath: string,
    request: EmbedRequest,
    writeFolders: WriteScope,
): Promise<string | null> {
    if (UNSAFE_EMBED_PATH.test(attachmentPath)) {
        return `Cannot embed '${attachmentPath}' as ![[...]]: attachment paths containing '#', '^', '|', '[' or ']' (or newlines) break wikilink embeds. Rename the file or omit embed_in_note.`;
    }
    if (!isValidNotePath(request.note)) {
        return `Invalid note path for embed_in_note: '${request.note}' (must be a vault-relative .md path).`;
    }
    const denied = refuseWrite(vault, request.note, "update", writeFolders);
    if (denied) return denied;
    const existing = await vault.readNote(request.note);
    if (existing === null) return `Note not found for embed_in_note: ${request.note}`;
    return null;
}

/**
 * Append `attachmentPath` embed to the requested note through editNoteChecked
 * so CouchDB revision checks, retries, group commit, WRITE_FOLDERS, and
 * READ_FOLDERS rules all apply (an upload can arrive minutes after the initial
 * check). Leaves the note untouched if it already embeds `attachmentPath`.
 */
export async function embedInNote(
    vault: VaultBackend,
    searchIndex: SearchIndex,
    writeFolders: WriteScope,
    vaultName: string,
    attachmentPath: string,
    request: EmbedRequest,
    onError?: (note: string, err: unknown) => void,
): Promise<{ ok: boolean; message: string }> {
    const block = buildEmbed(attachmentPath, request);
    let alreadyEmbedded = false;
    let result: Awaited<ReturnType<typeof editNoteChecked>>;
    try {
        result = await editNoteChecked(
            vault,
            searchIndex,
            writeFolders,
            request.note,
            (existing) => {
                alreadyEmbedded = false;
                if (hasEmbed(existing, attachmentPath)) {
                    alreadyEmbedded = true;
                    throw new EditRefused("Already embedded.");
                }
                return appendBlock(existing, block);
            },
        );
    } catch (err) {
        onError?.(request.note, err);
        return { ok: false, message: `File saved, but editing ${request.note} failed.` };
    }
    if (alreadyEmbedded) {
        return {
            ok: true,
            message: `Already embedded in ${request.note} (left as is).\n[Open note in Obsidian](${makeDeepLink(vaultName, request.note)})`,
        };
    }
    if ("refused" in result) {
        return { ok: false, message: `File saved, but it was not embedded: ${result.refused}` };
    }
    return {
        ok: true,
        message: `Embedded in ${request.note}.\n[Open note in Obsidian](${makeDeepLink(vaultName, request.note)})`,
    };
}
