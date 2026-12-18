/**
 * Short-lived download handles for attachments.
 *
 * read_attachment returns small images inline, as image content the model
 * sees. Anything else (a PDF, audio, video, or an image too large to send)
 * would cost the model a token per few bytes as base64, so the tool mints a
 * single-use handle bound to one vault path instead, and the agent fetches the
 * raw bytes from `/attachments/download/<token>` out of band (e.g. with curl).
 * This mirrors the upload URLs in uploads.ts.
 *
 * The token is the credential for the download route: 32 random bytes, valid
 * for one request and a few minutes, and only for the path it was minted for.
 * Path checks happen when the handle is created; the file is read from the
 * vault when the URL is fetched, so it is never held in memory meanwhile.
 */

import { randomBytes } from "crypto";
import type { Hono } from "hono";
import { AttachmentTooLargeError, type VaultBackend } from "./vault-backend.js";
import { ATTACHMENT_MIME_TYPES, attachmentExtension } from "./attachment-path.js";

export const DOWNLOAD_ROUTE_PREFIX = "/attachments/download/";

export interface DownloadHandle {
    token: string;
    path: string;
    expiresAt: number;
}

export interface DownloadRegistryOptions {
    ttlMs?: number;
    maxPending?: number;
    now?: () => number;
}

export class DownloadRegistry {
    private handles = new Map<string, DownloadHandle>();
    readonly ttlMs: number;
    private readonly maxPending: number;
    private readonly now: () => number;

    constructor(opts: DownloadRegistryOptions = {}) {
        this.ttlMs = opts.ttlMs ?? 10 * 60 * 1000;
        this.maxPending = opts.maxPending ?? 100;
        this.now = opts.now ?? Date.now;
    }

    create(path: string): DownloadHandle {
        this.prune();
        if (this.handles.size >= this.maxPending) {
            throw new Error(`Too many pending downloads (${this.maxPending}). Use or let expire the existing download URLs first.`);
        }
        const handle: DownloadHandle = { path, token: randomBytes(32).toString("base64url"), expiresAt: this.now() + this.ttlMs };
        this.handles.set(handle.token, handle);
        return handle;
    }

    /** Remove and return the handle (single use), or null when unknown or expired. */
    take(token: string): DownloadHandle | null {
        const handle = this.handles.get(token);
        if (!handle) return null;
        this.handles.delete(token);
        return handle.expiresAt > this.now() ? handle : null;
    }

    prune(): void {
        const now = this.now();
        for (const [token, handle] of this.handles) {
            if (handle.expiresAt <= now) this.handles.delete(token);
        }
    }
}

export interface DownloadRouteOptions {
    registry: DownloadRegistry;
    vault: VaultBackend;
    /** Largest file the route loads into memory to send it. */
    maxBytes: number;
    /** Called when the backend read throws. The client only gets a generic 500. */
    onError?: (path: string, err: unknown) => void;
}

export function mountAttachmentDownload(app: Hono, { registry, vault, maxBytes, onError }: DownloadRouteOptions): void {
    app.get(`${DOWNLOAD_ROUTE_PREFIX}:token`, async (c) => {
        // Hono routes HEAD here too. Answering it would use up the URL without
        // sending the file, e.g. when a link preview probes it first.
        if (c.req.method !== "GET") return c.body(null, 405, { Allow: "GET" });
        const handle = registry.take(c.req.param("token") ?? "");
        if (!handle) return c.json({ error: "Unknown, used or expired download URL. Call read_attachment again." }, 404);
        let data: Uint8Array | null;
        try {
            data = await vault.readAttachment(handle.path, { maxBytes });
        } catch (err) {
            if (err instanceof AttachmentTooLargeError) return c.json({ error: `Attachment is over the ${maxBytes}-byte download limit: ${handle.path}` }, 413);
            // The message can name the CouchDB host, so it stays in the server log.
            onError?.(handle.path, err);
            return c.json({ error: `Failed to read attachment: ${handle.path}` }, 500);
        }
        if (!data) return c.json({ error: `Attachment not found: ${handle.path}` }, 404);
        const name = handle.path.split("/").pop() ?? "attachment";
        return c.body(new Uint8Array(data), 200, {
            "Content-Type": ATTACHMENT_MIME_TYPES[attachmentExtension(handle.path)] ?? "application/octet-stream",
            "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
            "Cache-Control": "no-store",
            // The bytes come from the vault, so a browser must never render them as part of this origin.
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; sandbox",
        });
    });
}
