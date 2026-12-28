/**
 * READ_FOLDERS enforcement at the backend layer (rules in read-scope.ts).
 *
 * Every read of a hidden path answers as if nothing were there, without asking
 * the backend, so the answer can't depend on what is. Listings and change
 * feeds leave hidden files out. Writes are refused here as well, although the
 * tools already refuse them (refuseWrite), in case a code path gets past that
 * check.
 */

import { hiddenWriteMessage, NoteNotFoundError, type VaultBackend } from "./vault-backend.js";
import { isReadable, showsFolder, type ReadScope } from "./read-scope.js";
import { checkWrite, type WriteAction, type WriteScope } from "./write-scope.js";

/**
 * Refusal message when `action` on `path` is not allowed, or null when it is:
 * WRITE_FOLDERS has to allow it, and `vault` has to show the path. Call it
 * before looking whether the file exists. WRITE_FOLDERS comes first, so where
 * it refuses anyway the answer is the same for hidden and visible paths.
 */
export function refuseWrite(vault: VaultBackend, path: string, action: WriteAction, writeFolders: WriteScope): string | null {
    return checkWrite(path, action, writeFolders) ?? (vault.isReadable?.(path) === false ? hiddenWriteMessage(path) : null);
}

export function readScopedVault(inner: VaultBackend, scope: ReadScope): VaultBackend {
    if (scope === null) return inner;
    const visible = (path: string) => isReadable(path, scope);
    const requireVisible = (...paths: string[]) => {
        const hidden = paths.find((p) => !visible(p));
        if (hidden !== undefined) throw new Error(hiddenWriteMessage(hidden));
    };
    return {
        init: () => inner.init(),
        close: () => inner.close(),
        isReadable: visible,
        readNote: async (path) => (visible(path) ? inner.readNote(path) : null),
        readNoteRevision: inner.readNoteRevision ? async (path) => (visible(path) ? inner.readNoteRevision!(path) : null) : undefined,
        getMetadata: async (path) => (visible(path) ? inner.getMetadata(path) : null),
        getAttachmentInfo: async (path) => (visible(path) ? inner.getAttachmentInfo(path) : null),
        // Nothing to show in or below the folder: don't touch it, or the time taken would tell its size.
        listNotes: async (folder) => (showsFolder(folder ?? "", scope) ? (await inner.listNotes(folder)).filter(visible) : []),
        listNotesWithMtime: async (folder) => (showsFolder(folder ?? "", scope) ? (await inner.listNotesWithMtime(folder)).filter((n) => visible(n.path)) : []),
        listAttachments: inner.listAttachments ? async () => (await inner.listAttachments!()).filter((a) => visible(a.path)) : undefined,
        // The CouchDB backend skips hidden files before loading them (its
        // `isReadable` option); dropping them here too costs nothing.
        watchChanges: inner.watchChanges
            ? (callback, onAttachment) =>
                inner.watchChanges!(
                    (path, content, mtime, seq) => { if (visible(path)) callback(path, content, mtime, seq); },
                    onAttachment && ((path, info) => { if (visible(path)) onAttachment(path, info); }),
                )
            : undefined,
        catchUp: inner.catchUp
            ? (since, callback, onBatch, stats, onAttachment) =>
                inner.catchUp!(
                    since,
                    (path, content, mtime) => { if (visible(path)) callback(path, content, mtime); },
                    onBatch,
                    stats,
                    onAttachment && ((path, info) => { if (visible(path)) onAttachment(path, info); }),
                )
            : undefined,
        writeNote: async (path, content, options) => { requireVisible(path); return inner.writeNote(path, content, options); },
        updateNote: inner.updateNote
            ? async (path, apply, options) => {
                if (!visible(path)) throw new NoteNotFoundError(path);
                return inner.updateNote!(path, apply, options);
            }
            : undefined,
        editNote: inner.editNote
            ? async (path, apply) => {
                if (!visible(path)) throw new NoteNotFoundError(path);
                return inner.editNote!(path, apply);
            }
            : undefined,
        deleteNote: async (path) => { requireVisible(path); return inner.deleteNote(path); },
        moveNote: async (from, to) => { requireVisible(from, to); return inner.moveNote(from, to); },
        writeAttachment: async (path, data, options) => { requireVisible(path); return inner.writeAttachment(path, data, options); },
        deleteAttachment: async (path) => { requireVisible(path); return inner.deleteAttachment(path); },
        moveAttachment: async (from, to, options) => { requireVisible(from, to); return inner.moveAttachment(from, to, options); },
    };
}
