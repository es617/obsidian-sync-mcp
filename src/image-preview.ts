/**
 * Images returned to the model by read_attachment.
 *
 * A tool result can carry an image the model sees, but photos from a phone are
 * often several MB, larger than a tool result should be, and many are stored
 * sideways with an EXIF orientation tag. JPEG and PNG files that are too large
 * or not upright are decoded, turned upright, scaled to fit IMAGE_MAX_EDGE and
 * sent as JPEG. Other image types are sent as stored when they are small
 * enough. Decoding is pure JavaScript (jpeg-js, pngjs), so there is no native
 * dependency.
 */

import jpeg from "jpeg-js";
import { PNG } from "pngjs";

/** Image types MCP clients and model APIs accept inline. */
export const INLINE_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(["gif", "jpeg", "jpg", "png", "webp"]);

/** Longest edge of a scaled-down image. Claude scales larger images down to about this size anyway. */
export const IMAGE_MAX_EDGE = 1568;

const JPEG_QUALITY = 85;

/** jpeg-js refuses larger images by default; PNG is held to the same limit before it is decoded. */
const MAX_DECODE_MEGAPIXELS = 100;

const MIME: Record<string, string> = { gif: "image/gif", jpeg: "image/jpeg", jpg: "image/jpeg", png: "image/png", webp: "image/webp" };

export interface PreparedImage {
    data: Uint8Array;
    mimeType: string;
    /** Set when the image was decoded: its size as sent and as stored. */
    scaled?: { width: number; height: number; originalWidth: number; originalHeight: number };
}

interface Bitmap {
    width: number;
    height: number;
    /** RGBA, 4 bytes per pixel. */
    data: Uint8Array;
}

/**
 * The image to send for a file with extension `ext`, at most `maxBytes`, or
 * null when it can't be sent inline (unsupported type, still too large after
 * scaling, or not decodable). The caller then offers a download URL instead.
 */
export function prepareImage(bytes: Uint8Array, ext: string, maxBytes: number): PreparedImage | null {
    const mimeType = MIME[ext];
    if (!mimeType) return null;
    const isJpeg = mimeType === "image/jpeg";
    const orientation = isJpeg ? jpegOrientation(bytes) : 1;
    if (bytes.byteLength <= maxBytes && orientation === 1) return { data: bytes, mimeType };
    if (!isJpeg && mimeType !== "image/png") return null;

    let bitmap: Bitmap;
    try {
        bitmap = isJpeg ? decodeJpeg(bytes) : decodePng(bytes);
    } catch {
        return null;
    }
    const originalWidth = orientation >= 5 ? bitmap.height : bitmap.width;
    const originalHeight = orientation >= 5 ? bitmap.width : bitmap.height;
    const upright = orient(downscale(bitmap, IMAGE_MAX_EDGE), orientation);
    const data = new Uint8Array(jpeg.encode({ data: upright.data, width: upright.width, height: upright.height }, JPEG_QUALITY).data);
    if (data.byteLength > maxBytes) return null;
    return { data, mimeType: "image/jpeg", scaled: { width: upright.width, height: upright.height, originalWidth, originalHeight } };
}

function decodeJpeg(bytes: Uint8Array): Bitmap {
    const { width, height, data } = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: MAX_DECODE_MEGAPIXELS });
    return { width, height, data };
}

function decodePng(bytes: Uint8Array): Bitmap {
    // A small, highly compressed PNG can declare a huge size, so check the header before inflating it.
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.byteLength < 24 || view.getUint32(16) * view.getUint32(20) > MAX_DECODE_MEGAPIXELS * 1e6) throw new Error("PNG too large to decode");
    const png = PNG.sync.read(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    const data = new Uint8Array(png.data);
    // JPEG has no transparency: blend onto white, as an image viewer would show it.
    for (let i = 0; i < data.length; i += 4) {
        const alpha = data[i + 3];
        if (alpha === 255) continue;
        for (let c = 0; c < 3; c++) data[i + c] = Math.round((data[i + c] * alpha + 255 * (255 - alpha)) / 255);
        data[i + 3] = 255;
    }
    return { width: png.width, height: png.height, data };
}

/** Scale down so the longest edge is at most `maxEdge`, averaging the source pixels behind each output pixel. */
function downscale(src: Bitmap, maxEdge: number): Bitmap {
    const scale = maxEdge / Math.max(src.width, src.height);
    if (scale >= 1) return src;
    const width = Math.max(1, Math.round(src.width * scale));
    const height = Math.max(1, Math.round(src.height * scale));
    const data = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
        const y0 = Math.floor((y * src.height) / height);
        const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * src.height) / height));
        for (let x = 0; x < width; x++) {
            const x0 = Math.floor((x * src.width) / width);
            const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * src.width) / width));
            let r = 0, g = 0, b = 0;
            for (let sy = y0; sy < y1; sy++) {
                let i = (sy * src.width + x0) * 4;
                for (let sx = x0; sx < x1; sx++, i += 4) {
                    r += src.data[i];
                    g += src.data[i + 1];
                    b += src.data[i + 2];
                }
            }
            const n = (y1 - y0) * (x1 - x0);
            const o = (y * width + x) * 4;
            data[o] = r / n;
            data[o + 1] = g / n;
            data[o + 2] = b / n;
            data[o + 3] = 255;
        }
    }
    return { width, height, data };
}

/** Apply an EXIF orientation (1-8), so the image is upright without the tag. */
function orient(src: Bitmap, orientation: number): Bitmap {
    if (orientation < 2 || orientation > 8) return src;
    const swap = orientation >= 5;
    const width = swap ? src.height : src.width;
    const height = swap ? src.width : src.height;
    const data = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            // Where the pixel shown at (x, y) sits in the stored image.
            let sx: number, sy: number;
            switch (orientation) {
                case 2: sx = src.width - 1 - x; sy = y; break;
                case 3: sx = src.width - 1 - x; sy = src.height - 1 - y; break;
                case 4: sx = x; sy = src.height - 1 - y; break;
                case 5: sx = y; sy = x; break;
                case 6: sx = y; sy = src.height - 1 - x; break;
                case 7: sx = src.width - 1 - y; sy = src.height - 1 - x; break;
                default: sx = src.width - 1 - y; sy = x; break;
            }
            const i = (sy * src.width + sx) * 4;
            const o = (y * width + x) * 4;
            data[o] = src.data[i];
            data[o + 1] = src.data[i + 1];
            data[o + 2] = src.data[i + 2];
            data[o + 3] = src.data[i + 3];
        }
    }
    return { width, height, data };
}

/** The EXIF orientation of a JPEG (1 = upright), read from its APP1 segment. */
export function jpegOrientation(bytes: Uint8Array): number {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.byteLength < 4 || view.getUint16(0) !== 0xffd8) return 1;
    let offset = 2;
    while (offset + 4 <= bytes.byteLength && bytes[offset] === 0xff) {
        const marker = bytes[offset + 1];
        // Start of scan: the image data follows and no more metadata does.
        if (marker === 0xda) break;
        const length = view.getUint16(offset + 2);
        const start = offset + 4;
        if (marker === 0xe1 && start + 14 <= bytes.byteLength && view.getUint32(start) === 0x45786966 && view.getUint16(start + 4) === 0) {
            return exifOrientation(view, start + 6, Math.min(offset + 2 + length, bytes.byteLength));
        }
        offset += 2 + length;
    }
    return 1;
}

function exifOrientation(view: DataView, tiff: number, end: number): number {
    const little = view.getUint16(tiff) === 0x4949;
    const u16 = (at: number) => view.getUint16(at, little);
    const ifd = tiff + view.getUint32(tiff + 4, little);
    if (ifd + 2 > end) return 1;
    const count = u16(ifd);
    for (let i = 0; i < count; i++) {
        const entry = ifd + 2 + i * 12;
        if (entry + 12 > end) break;
        if (u16(entry) === 0x0112) {
            const value = u16(entry + 8);
            return value >= 1 && value <= 8 ? value : 1;
        }
    }
    return 1;
}
