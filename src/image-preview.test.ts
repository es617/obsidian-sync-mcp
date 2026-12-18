import { describe, it } from "node:test";
import assert from "node:assert/strict";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { prepareImage, jpegOrientation, IMAGE_MAX_EDGE } from "./image-preview.js";

type Color = [number, number, number, number];

/** RGBA pixels where `color(x, y)` picks each pixel. */
function pixels(width: number, height: number, color: (x: number, y: number) => Color): Buffer {
    const data = Buffer.alloc(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(color(x, y), (y * width + x) * 4);
    return data;
}

function makeJpeg(width: number, height: number, color: (x: number, y: number) => Color): Uint8Array {
    return new Uint8Array(jpeg.encode({ data: pixels(width, height, color), width, height }, 90).data);
}

function makePng(width: number, height: number, color: (x: number, y: number) => Color): Uint8Array {
    const png = new PNG({ width, height });
    png.data = pixels(width, height, color);
    return new Uint8Array(PNG.sync.write(png));
}

/** Insert an EXIF APP1 segment holding only an orientation tag right after the JPEG's SOI marker. */
function withOrientation(file: Uint8Array, orientation: number, little = false): Uint8Array {
    const tiff = Buffer.alloc(26);
    if (little) {
        tiff.write("II", 0);
        tiff.writeUInt16LE(42, 2);
        tiff.writeUInt32LE(8, 4);
        tiff.writeUInt16LE(1, 8);
        tiff.writeUInt16LE(0x0112, 10);
        tiff.writeUInt16LE(3, 12);
        tiff.writeUInt32LE(1, 14);
        tiff.writeUInt16LE(orientation, 18);
    } else {
        tiff.write("MM", 0);
        tiff.writeUInt16BE(42, 2);
        tiff.writeUInt32BE(8, 4);
        tiff.writeUInt16BE(1, 8);
        tiff.writeUInt16BE(0x0112, 10);
        tiff.writeUInt16BE(3, 12);
        tiff.writeUInt32BE(1, 14);
        tiff.writeUInt16BE(orientation, 18);
    }
    const body = Buffer.concat([Buffer.from("Exif\0\0", "binary"), tiff]);
    const header = Buffer.alloc(4);
    header.writeUInt16BE(0xffe1, 0);
    header.writeUInt16BE(body.length + 2, 2);
    return new Uint8Array(Buffer.concat([Buffer.from(file.subarray(0, 2)), header, body, Buffer.from(file.subarray(2))]));
}

const decode = (data: Uint8Array) => jpeg.decode(data, { useTArray: true, formatAsRGBA: true });
const pixelAt = (img: { width: number; data: Uint8Array }, x: number, y: number) => [...img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 3)];
const near = (actual: number[], expected: number[]) => actual.every((v, i) => Math.abs(v - expected[i]) < 40);

/** Smooth waves: large as PNG, small as JPEG, like a photo. */
const wavy = (x: number, y: number): Color => [128 + 127 * Math.sin(x / 7) * Math.cos(y / 11), 128 + 127 * Math.sin((x + y) / 13), 128, 255].map(Math.round) as Color;
const RED: Color = [255, 0, 0, 255];
const BLUE: Color = [0, 0, 255, 255];

describe("prepareImage", () => {
    it("sends a small upright image unchanged", () => {
        const png = makePng(4, 4, () => RED);
        const out = prepareImage(png, "png", 10_000);
        assert.deepEqual(out, { data: png, mimeType: "image/png" });
        const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
        assert.equal(prepareImage(gif, "gif", 100)?.mimeType, "image/gif");
    });

    it("scales a large JPEG down to IMAGE_MAX_EDGE and keeps it under the limit", () => {
        const width = IMAGE_MAX_EDGE * 2;
        const big = makeJpeg(width, 400, (x) => (x < width / 2 ? RED : BLUE));
        const out = prepareImage(big, "jpg", big.byteLength - 1);
        assert.ok(out?.scaled, "scaled");
        assert.deepEqual(out.scaled, { width: IMAGE_MAX_EDGE, height: 200, originalWidth: width, originalHeight: 400 });
        assert.ok(out.data.byteLength < big.byteLength);
        const img = decode(out.data);
        assert.equal(img.width, IMAGE_MAX_EDGE);
        assert.ok(near(pixelAt(img, 10, 100), [255, 0, 0]) && near(pixelAt(img, IMAGE_MAX_EDGE - 10, 100), [0, 0, 255]));
    });

    for (const little of [false, true]) {
        it(`turns a JPEG with EXIF orientation 6 upright, even when small (${little ? "little" : "big"}-endian)`, () => {
            // Stored 40×20 with red on the left; orientation 6 means it is shown turned 90° clockwise, red on top.
            const stored = withOrientation(makeJpeg(40, 20, (x) => (x < 20 ? RED : BLUE)), 6, little);
            assert.equal(jpegOrientation(stored), 6);
            const out = prepareImage(stored, "jpeg", 100_000);
            assert.deepEqual(out?.scaled, { width: 20, height: 40, originalWidth: 20, originalHeight: 40 });
            const img = decode(out!.data);
            assert.ok(near(pixelAt(img, 10, 5), [255, 0, 0]), "red on top");
            assert.ok(near(pixelAt(img, 10, 35), [0, 0, 255]), "blue at the bottom");
        });
    }

    it("blends a transparent PNG onto white when it has to be re-encoded", () => {
        const png = makePng(IMAGE_MAX_EDGE + 100, 200, (x, y) => (x < 100 ? [0, 0, 0, 0] : wavy(x, y)));
        const out = prepareImage(png, "png", png.byteLength - 1);
        assert.equal(out?.mimeType, "image/jpeg");
        assert.ok(near(pixelAt(decode(out!.data), 2, 50), [255, 255, 255]), "transparent became white");
    });

    it("returns null for other types, undecodable files, and images still too large after scaling", () => {
        assert.equal(prepareImage(new Uint8Array(10), "pdf", 100), null);
        assert.equal(prepareImage(new Uint8Array(200), "webp", 100), null, "webp is never re-encoded");
        assert.equal(prepareImage(new Uint8Array(200).fill(7), "png", 100), null, "not a PNG");
        const noisy = makeJpeg(400, 400, () => [Math.random() * 255, Math.random() * 255, Math.random() * 255, 255]);
        assert.equal(prepareImage(noisy, "jpg", 1000), null);
    });

    it("refuses to inflate a PNG that declares a huge size", () => {
        const png = makePng(1, 1, () => RED);
        const view = new DataView(png.buffer, png.byteOffset);
        view.setUint32(16, 20_000);
        view.setUint32(20, 20_000);
        assert.equal(prepareImage(png, "png", 10), null);
    });
});

describe("jpegOrientation", () => {
    it("is 1 without EXIF, for non-JPEG data and for out-of-range values", () => {
        assert.equal(jpegOrientation(makeJpeg(2, 2, () => RED)), 1);
        assert.equal(jpegOrientation(new Uint8Array([1, 2, 3, 4, 5])), 1);
        assert.equal(jpegOrientation(withOrientation(makeJpeg(2, 2, () => RED), 9)), 1);
    });
});
