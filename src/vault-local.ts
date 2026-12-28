import { readFile, writeFile, unlink, mkdir, stat, lstat, realpath, rename, link, copyFile, chmod, access, utimes } from "fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "path";
import { realpathSync, constants } from "fs";
import { glob } from "fs/promises";
import { randomBytes } from "crypto";
import { parseFrontmatterAndLinks } from "./parse.js";
import { validateNotePath, isValidNotePath } from "./note-path.js";
import { validateAttachmentPath, isValidAttachmentPath } from "./attachment-path.js";
import { hiddenWriteMessage, AttachmentExistsError, AttachmentMoveIncompleteError, NoteExistsError, NoteNotFoundError, type NoteWriteOptions, type VaultBackend, type NoteInfo, type NoteListing, type AttachmentInfo, type WriteOptions, type MoveOptions } from "./vault-backend.js";
import { KeyedLock } from "./keyed-lock.js";
import { fold } from "./write-scope.js";

export class LocalVault implements VaultBackend {
    private root: string;
    /** fs calls used by moveNoReplace, replaceable in tests to simulate failures. */
    protected linkFile = link;
    protected unlinkSource = unlink;

    private refuseSymlinkWrites: boolean;
    private hideSymlinks: boolean;
    private isShown: (path: string) => boolean;
    /**
     * Per-note lock (see lockKey): makes an edit's read and write one step,
     * and orders it against this server's writes, deletes and moves of the
     * note. Other programs (Obsidian, sync tools) don't take it.
     */
    private noteLock = new KeyedLock();

    /**
     * `refuseSymlinkWrites`: refuse to write, delete or move through a symlink
     * (file or folder) anywhere on the path. Set when WRITE_FOLDERS is, because
     * the permission check sees the requested path: a symlink MCP/alias.md ->
     * Raw/a.md would otherwise let a write in MCP/ change a create-only note.
     *
     * `hideSymlinks`: treat anything reached through a symlink as absent, in
     * reads and listings. Set when READ_FOLDERS is, for the same reason:
     * Public/alias -> Private would otherwise show a hidden folder.
     *
     * `isReadable`: listings skip what it rejects before any further file
     * access. Hiding files is readScopedVault's job; this saves the work.
     */
    constructor(vaultPath: string, { refuseSymlinkWrites = false, hideSymlinks = false, isReadable = () => true }: { refuseSymlinkWrites?: boolean; hideSymlinks?: boolean; isReadable?: (path: string) => boolean } = {}) {
        this.root = realpathSync(resolve(vaultPath));
        this.refuseSymlinkWrites = refuseSymlinkWrites;
        this.hideSymlinks = hideSymlinks;
        this.isShown = isReadable;
    }

    /** Whether `real`, the resolved form of `path`, is somewhere else: only case and Unicode form may differ. */
    private isElsewhere(path: string, real: string): boolean {
        const same = (s: string) => s.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^\/|\/$/g, "").normalize("NFC").toLowerCase();
        return same(relative(this.root, real).split(sep).join("/")) !== same(path);
    }

    /** Whether a file or folder on `path` is itself a symlink, dangling or not. */
    async crossesSymlink(path: string): Promise<boolean> {
        for (let current = resolve(this.root, path); current.startsWith(this.root + sep); current = dirname(current)) {
            if (await this.isSymlink(current)) return true;
        }
        return false;
    }

    /** With hideSymlinks: whether the existing file or folder at `path` is reached through a symlink. */
    private async isHiddenLink(path: string): Promise<boolean> {
        if (!this.hideSymlinks) return false;
        try {
            return this.isElsewhere(path, await realpath(resolve(this.root, path)));
        } catch {
            return true; // Vanished, or a dangling symlink.
        }
    }

    /** safePath for a read, or null when hideSymlinks makes the file count as absent. */
    private async readPath(path: string, kind: "note" | "attachment"): Promise<string | null> {
        // Before safePath, whose refusals would tell where a symlink leads.
        if (kind === "note") validateNotePath(path);
        else validateAttachmentPath(path);
        if (await this.isHiddenLink(path)) return null;
        return this.safePath(path, kind);
    }

    /**
     * safePath for a write, delete or move. With refuseSymlinkWrites, the
     * resolved path must be the requested one; only case and Unicode form may
     * differ (case-insensitive file systems return the on-disk spelling).
     */
    private async writePath(path: string, kind: "note" | "attachment", options: { noSymlink?: boolean } = {}): Promise<string> {
        const refuse = () => {
            // With READ_FOLDERS the link counts as hidden, so it gets the answer hidden paths get.
            throw new Error(this.hideSymlinks ? hiddenWriteMessage(path) : `Refusing to modify a file through a symlink while WRITE_FOLDERS is set: ${path}`);
        };
        if (this.refuseSymlinkWrites) {
            // Before safePath, whose refusals would tell whether the target exists.
            if (kind === "note") validateNotePath(path);
            else validateAttachmentPath(path);
            if (await this.crossesSymlink(path)) refuse();
        }
        const real = await this.safePath(path, kind, options);
        if (this.refuseSymlinkWrites && this.isElsewhere(path, real)) refuse();
        return real;
    }

    private async safePath(path: string, kind: "note" | "attachment" | "folder" = "folder", { noSymlink = false } = {}): Promise<string> {
        // Note operations must target a real note (.md, no dot-folders, etc.)
        // and attachment operations an allowed media file; folder listing
        // passes a directory and skips this.
        if (kind === "note") validateNotePath(path);
        if (kind === "attachment") validateAttachmentPath(path);
        const full = resolve(this.root, path);
        // Lexical check first (catches ../ without hitting disk)
        if (!full.startsWith(this.root + sep)) {
            throw new Error("Path traversal blocked");
        }
        // Resolve symlinks and re-check (catches symlink escapes). A path
        // that doesn't exist yet resolves through its nearest existing
        // ancestor, so a symlinked parent can't redirect a write either.
        const real = await this.resolveExisting(full);
        if (!real.startsWith(this.root + sep)) {
            throw new Error("Path traversal blocked");
        }
        // The name was validated, but a symlink inside the vault can point at
        // a note, a dot-folder or another type, so the target must pass too.
        if (kind !== "folder" && !this.isValidKind(relative(this.root, real), kind)) {
            throw new Error("Path traversal blocked");
        }
        // realpath fails with ENOENT on a dangling symlink, so it resolves as
        // a new file, but a write would follow it and create outside the vault.
        if (await this.hasDanglingSymlink(full)) {
            throw new Error("Path traversal blocked");
        }
        // Writing or deleting through a symlink would act on its target, a
        // different path from the one the caller named.
        if (noSymlink && (await this.isSymlink(full))) {
            throw new Error(`Refusing to modify a symlink: ${path}`);
        }
        return real;
    }

    /**
     * mkdir for an attachment write to `fullPath` (from safePath), then check
     * the path again: a folder swapped for a symlink since would redirect the
     * write. Returns false when mkdir fails.
     */
    private async mkdirChecked(path: string, fullPath: string): Promise<boolean> {
        try {
            await mkdir(dirname(fullPath), { recursive: true });
        } catch {
            return false;
        }
        if ((await this.safePath(path, "attachment", { noSymlink: true })) !== fullPath) {
            throw new Error("Path traversal blocked");
        }
        return true;
    }

    /**
     * The lock key of a note at `real` (from safePath): its vault-relative
     * path, folded, so two spellings of one file on a case-insensitive file
     * system share a lock (on a case-sensitive one, two notes that differ
     * only in case share it too, which only orders them). A note reached
     * through a symlink shares its target's key.
     */
    private lockKey(real: string): string {
        return fold(relative(this.root, real).split(sep).join("/"));
    }

    private isValidKind(rel: string, kind: "note" | "attachment"): boolean {
        const path = rel.split(sep).join("/");
        return kind === "note" ? isValidNotePath(path) : isValidAttachmentPath(path);
    }

    private async isSymlink(full: string): Promise<boolean> {
        try {
            return (await lstat(full)).isSymbolicLink();
        } catch (e: any) {
            if (e.code === "ENOENT") return false;
            throw e;
        }
    }

    /**
     * realpath of `full`, or for a path that doesn't exist yet the realpath of
     * its nearest existing ancestor joined with the rest.
     */
    private async resolveExisting(full: string): Promise<string> {
        const rest: string[] = [];
        let current = full;
        for (;;) {
            try {
                return join(await realpath(current), ...rest);
            } catch (e: any) {
                if (e.code !== "ENOENT") throw e;
                const parent = dirname(current);
                if (parent === current) return full; // reached filesystem root
                rest.unshift(basename(current));
                current = parent;
            }
        }
    }

    /** Whether `full` or one of its ancestors below the root is a symlink to nothing. */
    private async hasDanglingSymlink(full: string): Promise<boolean> {
        for (let current = full; current !== this.root; current = dirname(current)) {
            let s;
            try {
                s = await lstat(current);
            } catch (e: any) {
                if (e.code === "ENOENT") continue;
                throw e;
            }
            // The nearest existing entry decides: anything but a symlink is
            // real, and a resolvable symlink was checked by resolveExisting.
            if (!s.isSymbolicLink()) return false;
            try {
                await realpath(current);
                return false;
            } catch (e: any) {
                if (e.code === "ENOENT") return true;
                throw e;
            }
        }
        return false;
    }

    async init(): Promise<void> {}

    async close(): Promise<void> {}

    async readNote(path: string): Promise<string | null> {
        const fullPath = await this.readPath(path, "note");
        if (fullPath === null) return null;
        try {
            return await readFile(fullPath, "utf-8");
        } catch {
            return null;
        }
    }

    async writeNote(path: string, content: string, { mode = "upsert" }: NoteWriteOptions = {}): Promise<boolean> {
        const fullPath = await this.writePath(path, "note");
        return await this.noteLock.run([this.lockKey(fullPath)], () => this.writeNoteUnlocked(path, fullPath, content, mode));
    }

    /** The caller holds the note's lock. */
    private async writeNoteUnlocked(path: string, fullPath: string, content: string, mode: "upsert" | "create" | "update"): Promise<boolean> {
        try {
            if (mode !== "update") await mkdir(dirname(fullPath), { recursive: true });
        } catch {
            return false;
        }
        const result = await this.replaceFile(fullPath, content, mode);
        if (result === "exists") throw new NoteExistsError(path);
        if (result === "missing") throw new NoteNotFoundError(path);
        return result === "written";
    }

    async editNote(path: string, apply: (content: string) => string): Promise<string | false> {
        // Read first, as readNote: a note hidden by hideSymlinks is missing, not refused.
        if ((await this.readPath(path, "note")) === null) throw new NoteNotFoundError(path);
        const fullPath = await this.writePath(path, "note");
        return await this.noteLock.run([this.lockKey(fullPath)], async () => {
            let existing: string;
            try {
                existing = await readFile(fullPath, "utf-8");
            } catch {
                throw new NoteNotFoundError(path);
            }
            const content = apply(existing);
            // "update": a note another program deleted since the read isn't recreated.
            return (await this.writeNoteUnlocked(path, fullPath, content, "update")) ? content : false;
        });
    }

    /**
     * Write `data` to `fullPath` (from safePath) through a hidden temporary
     * file in the same folder, put in place in one step, so a reader (this
     * server, Obsidian, a sync tool) sees the old file or the new one, never
     * part of either. rename never follows a symlink at `fullPath`: it
     * replaces it. The new file keeps the old one's permissions (and on macOS
     * its creation time), and an old file this process may not write is
     * refused, as an in-place write would be. Modes as in NoteWriteOptions:
     * - "upsert": renamed over whatever is there.
     * - "create": "exists" when a file is there; moveNoReplace puts it in
     *   place, so a file another program created meanwhile is kept.
     * - "update": "missing" when no file is there. Checked before the
     *   temporary file is written, so a delete by another program during
     *   that write is undone.
     * "failed": nothing was written. The temporary file never outlives the call.
     */
    private async replaceFile(fullPath: string, data: string | Uint8Array, mode: "upsert" | "create" | "update"): Promise<"written" | "exists" | "missing" | "failed"> {
        // A dot-file ending in .tmp is neither a note nor an attachment, so the
        // watcher, the listings and Obsidian skip it.
        const temp = join(dirname(fullPath), `.${randomBytes(6).toString("hex")}.obsidian-mcp.tmp`);
        let old;
        try {
            old = await stat(fullPath);
        } catch (e: any) {
            if (e.code !== "ENOENT") return "failed";
        }
        if (mode === "create" && old) return "exists";
        if (mode === "update" && !old) return "missing";
        let renamed = false;
        try {
            // "wx": never write into a file that happens to have the temporary name.
            await writeFile(temp, data, { flag: "wx" });
            if (old) {
                await access(fullPath, constants.W_OK);
                await chmod(temp, old.mode & 0o7777);
                // macOS lowers a file's creation time to an mtime set before
                // it, so the old one carries over; other systems can't set it.
                if (process.platform === "darwin") {
                    const now = new Date();
                    await utimes(temp, now, old.birthtime).then(() => utimes(temp, now, now)).catch(() => {});
                }
            }
            if (mode === "create") {
                const result = await this.moveNoReplace(temp, fullPath, fullPath);
                if (result === "exists") return "exists";
                return result === "failed" ? "failed" : "written";
            }
            await rename(temp, fullPath);
            renamed = true;
            return "written";
        } catch {
            return "failed";
        } finally {
            // Already gone after a move; left behind by a failure or a copying move.
            if (!renamed) await unlink(temp).catch(() => {});
        }
    }

    async deleteNote(path: string): Promise<boolean> {
        const fullPath = await this.writePath(path, "note");
        return await this.noteLock.run([this.lockKey(fullPath)], async () => {
            try {
                await unlink(fullPath);
                return true;
            } catch {
                return false;
            }
        });
    }

    /** True when both paths name the same file (same device and inode). */
    private async sameFile(a: string, b: string): Promise<boolean> {
        try {
            const [sa, sb] = await Promise.all([stat(a), stat(b)]);
            return sa.dev === sb.dev && sa.ino === sb.ino;
        } catch {
            return false;
        }
    }

    /**
     * Move `fromPath` to `toPath` without replacing anything there: hard-link,
     * or copy where links aren't supported, then remove the source. rename()
     * can't be used because it replaces an existing destination.
     *
     * - "moved": done.
     * - "exists": something else is already at the destination.
     * - "failed": nothing changed. If removing the source failed after the link,
     *   the link is undone: two names for one file would let a write to the
     *   source change the destination.
     * - "copy-left": the copy exists but the source couldn't be removed; the two
     *   are independent files.
     *
     * `requested` is the destination as the caller spelled it (absolute).
     */
    private async moveNoReplace(fromPath: string, toPath: string, requested: string): Promise<"moved" | "exists" | "failed" | "copy-left"> {
        let linked = true;
        try {
            await this.linkFile(fromPath, toPath);
        } catch (e: any) {
            if (e.code === "EEXIST") {
                // A case-insensitive mount whose realpath keeps the requested case
                // (WSL /mnt/c, Docker Desktop bind mounts) makes a case-only rename
                // look like a move onto an existing file: it's the source itself.
                if (fromPath.toLowerCase() === toPath.toLowerCase() && (await this.sameFile(fromPath, toPath))) {
                    try {
                        await rename(fromPath, requested);
                        return "moved";
                    } catch {
                        return "failed";
                    }
                }
                return "exists";
            }
            if (e.code === "ENOENT") return "failed";
            // Cross-device, or a filesystem without hard links (codes vary: EXDEV,
            // EPERM, ENOTSUP, ENOSYS on some FUSE mounts...): copy, then delete.
            linked = false;
            try {
                await copyFile(fromPath, toPath, constants.COPYFILE_EXCL);
            } catch (copyErr: any) {
                return copyErr.code === "EEXIST" ? "exists" : "failed";
            }
        }
        try {
            await this.unlinkSource(fromPath);
            return "moved";
        } catch {
            if (!linked) return "copy-left";
            if (await this.sameFile(fromPath, toPath)) await unlink(toPath).catch(() => {});
            return "failed";
        }
    }

    async moveNote(from: string, to: string): Promise<boolean> {
        const fromPath = await this.writePath(from, "note");
        const toPath = await this.writePath(to, "note");
        return await this.noteLock.run([this.lockKey(fromPath), this.lockKey(toPath)], () => this.moveNoteUnlocked(from, to, fromPath, toPath));
    }

    private async moveNoteUnlocked(from: string, to: string, fromPath: string, toPath: string): Promise<boolean> {
        if (fromPath === toPath) {
            // Same file: a no-op, or a case-only rename on a case-insensitive
            // filesystem, where toPath is the realpath and has the old case.
            try {
                await rename(fromPath, resolve(this.root, to));
                return true;
            } catch {
                return false;
            }
        }
        try {
            await mkdir(dirname(toPath), { recursive: true });
        } catch {
            return false;
        }
        const result = await this.moveNoReplace(fromPath, toPath, resolve(this.root, to));
        if (result === "exists") throw new NoteExistsError(to);
        if (result === "copy-left") {
            // Report a failed move with nothing changed, rather than two copies.
            await unlink(toPath).catch(() => {});
            return false;
        }
        return result === "moved";
    }

    async getMetadata(path: string): Promise<NoteInfo | null> {
        const fullPath = await this.readPath(path, "note");
        if (fullPath === null) return null;
        try {
            const [content, s] = await Promise.all([
                readFile(fullPath, "utf-8"),
                stat(fullPath),
            ]);
            return {
                path,
                size: s.size,
                ctime: s.birthtimeMs,
                mtime: s.mtimeMs,
                ...parseFrontmatterAndLinks(content),
            };
        } catch {
            return null;
        }
    }

    async listNotes(folder?: string): Promise<string[]> {
        const notes = await this.listNotesWithMtime(folder);
        return notes.map((n) => n.path);
    }

    async listNotesWithMtime(folder?: string): Promise<NoteListing[]> {
        if (folder && !folder.endsWith("/")) folder += "/";
        if (folder && (await this.isHiddenLink(folder))) return [];
        const searchDir = folder ? await this.safePath(folder) : this.root;
        const entries: string[] = [];
        try {
            for await (const entry of glob("**/*.md", { cwd: searchDir })) {
                // glob answers with the platform's separator; paths use '/'.
                const full = folder ? `${folder}${entry.split(sep).join("/")}` : entry.split(sep).join("/");
                if (!isValidNotePath(full) || !this.isShown(full) || (await this.isHiddenLink(full))) continue;
                entries.push(full);
            }
        } catch {
            return [];
        }
        const results = await Promise.all(
            entries.map(async (p) => {
                try {
                    const s = await stat(resolve(this.root, p));
                    return { path: p, mtime: s.mtimeMs };
                } catch {
                    return { path: p, mtime: 0 };
                }
            }),
        );
        return results.sort((a, b) => a.path.localeCompare(b.path));
    }

    async writeAttachment(path: string, data: Uint8Array, { overwrite = false }: WriteOptions = {}): Promise<boolean> {
        const fullPath = await this.writePath(path, "attachment", { noSymlink: true });
        if (!(await this.mkdirChecked(path, fullPath))) return false;
        // Without overwrite, moveNoReplace refuses an existing file in the same
        // step as the create, so two concurrent creates can't both succeed. A
        // symlink put in place since safePath checked is replaced, not followed.
        const result = await this.replaceFile(fullPath, data, overwrite ? "upsert" : "create");
        if (result === "exists") throw new AttachmentExistsError(path);
        return result === "written";
    }

    async deleteAttachment(path: string): Promise<boolean> {
        const fullPath = await this.writePath(path, "attachment", { noSymlink: true });
        try {
            await unlink(fullPath);
            return true;
        } catch {
            return false;
        }
    }

    async moveAttachment(from: string, to: string, { overwrite = false }: MoveOptions = {}): Promise<boolean> {
        const fromPath = await this.writePath(from, "attachment", { noSymlink: true });
        const toPath = await this.writePath(to, "attachment", { noSymlink: true });
        if (fromPath === toPath) {
            // Same file, which link below would refuse with EEXIST. rename is a
            // no-op here, or the case-only rename on a case-insensitive filesystem.
            try {
                await rename(fromPath, resolve(this.root, to));
                return true;
            } catch {
                return false;
            }
        }
        if (!(await this.mkdirChecked(to, toPath))) return false;
        if (overwrite) {
            try {
                await rename(fromPath, toPath);
                return true;
            } catch (e: any) {
                if (e.code !== "EXDEV") return false;
            }
            // Cross-device: copy over the destination, then delete the source.
            try {
                await copyFile(fromPath, toPath);
            } catch {
                return false;
            }
            try {
                await unlink(fromPath);
                return true;
            } catch {
                throw new AttachmentMoveIncompleteError(from, to);
            }
        }
        const result = await this.moveNoReplace(fromPath, toPath, resolve(this.root, to));
        if (result === "exists") throw new AttachmentExistsError(to);
        if (result === "copy-left") throw new AttachmentMoveIncompleteError(from, to);
        return result === "moved";
    }

    async getAttachmentInfo(path: string): Promise<AttachmentInfo | null> {
        const fullPath = await this.readPath(path, "attachment");
        if (fullPath === null) return null;
        try {
            const s = await stat(fullPath);
            if (!s.isFile()) return null;
            return { path, size: s.size, ctime: s.birthtimeMs, mtime: s.mtimeMs };
        } catch {
            return null;
        }
    }

    async listAttachments(): Promise<AttachmentInfo[]> {
        const results: AttachmentInfo[] = [];
        try {
            // Dot-folders (.obsidian, .trash, .git) are never attachments; skip them while walking.
            for await (const entry of glob("**/*", { cwd: this.root, exclude: (p: any) => String(typeof p === "string" ? p : p.name).split(/[/\\]/).some((seg: string) => seg.startsWith(".")) })) {
                const path = entry.split(sep).join("/");
                if (!isValidAttachmentPath(path) || !this.isShown(path) || (await this.isHiddenLink(path))) continue;
                try {
                    // A symlink out of the vault would leak the target's name and
                    // size, and one to a note or dot-folder isn't an attachment.
                    const real = await realpath(resolve(this.root, path));
                    if (!real.startsWith(this.root + sep) || !this.isValidKind(relative(this.root, real), "attachment")) continue;
                    const s = await stat(real);
                    if (s.isFile()) results.push({ path, size: s.size, ctime: s.birthtimeMs, mtime: s.mtimeMs });
                } catch {
                    // Vanished between listing and stat, or a dangling symlink.
                }
            }
        } catch {
            return [];
        }
        return results.sort((a, b) => a.path.localeCompare(b.path));
    }
}
