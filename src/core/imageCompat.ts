/**
 * QQNT outgoing image compatibility & normalization pipeline.
 *
 * Downstream OneBot clients frequently pass images with:
 * - Wrong or missing file extensions / MIME types (e.g. a GIF named .jpg)
 * - Formats QQ clients poorly support or fail to animate (animated WebP, APNG,
 *   static WebP, AVIF, HEIC/HEIF, BMP, TIFF, SVG, ICO, JPEG XL, etc.)
 * - Exotic color spaces / metadata (CMYK JPEG, EXIF-rotated JPEG, 16-bit PNG)
 * - Missing or wrong dimensions / picType (sending picType=0 or width=0 makes
 *   GIFs freeze or break thumbnails across QQ clients)
 *
 * This module inspects magic bytes directly (never trusting filename/MIME),
 * fast-passes already compatible JPEG/PNG/GIF with exact QQNT metadata
 * (picType 1000/1001/2000 + real width/height), and normalizes incompatible
 * or animated non-GIF images via ffmpeg (including a pure-TS WebP ANMF demuxer
 * & RGBA canvas compositor so animated WebP works even on ffmpeg 5.x/6.x).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

/** NTQQ picElement.picType values. */
export const PIC_TYPE = {
    JPEG: 1000,
    PNG: 1001,
    WEBP: 1002,
    PROG_JPEG: 1003,
    BMP: 1005,
    GIF: 2000,
    APNG: 2001,
} as const;

export type DetectedImageFormat =
    | 'jpg'
    | 'png'
    | 'apng'
    | 'gif'
    | 'webp'
    | 'avif'
    | 'heif'
    | 'bmp'
    | 'tiff'
    | 'ico'
    | 'svg'
    | 'jxl'
    | 'jp2'
    | 'unknown';

export interface ImageInspection {
    format: DetectedImageFormat;
    animated: boolean;
    hasAlpha: boolean;
    width: number;
    height: number;
    /** JPEG EXIF orientation 1..8 (1 = upright). */
    orientation: number;
    /** JPEG SOF component count (4 = CMYK/YCCK). */
    jpegComponents?: number;
    /** JPEG SOF sample precision (standard is 8). */
    jpegPrecision?: number;
    /** JPEG SOF marker byte (0xC0 baseline, 0xC2 progressive, etc.). */
    jpegSofMarker?: number;
    /** PNG IHDR bit depth (standard is <= 8; 16-bit needs normalization). */
    pngBitDepth?: number;
    /** WebP lossless VP8L indicator. */
    webpLossless?: boolean;
    /** WebP ANMF frame count (when animated). */
    webpFrameCount?: number;
}

export interface NormalizedImage {
    data: Buffer;
    ext: 'jpg' | 'png' | 'gif' | 'webp' | 'bmp';
    picType: number;
    width: number;
    height: number;
    animated: boolean;
    transcoded: boolean;
    reason?: string;
}

export interface NormalizeImageOptions {
    /** Allow animated GIF output (default true; set false for static avatars). */
    allowAnimation?: boolean;
    /** Directory for temporary transcoding files (defaults to os.tmpdir()). */
    tempDir?: string;
    /** Target maximum animated GIF size in bytes before compact retry (default 10 MB). */
    maxGifBytes?: number;
}

const DEFAULT_MAX_GIF_BYTES = 10 * 1024 * 1024;
const MAX_ANIM_FRAMES = 300;
const MAX_ANIM_SIDE = 1080;

function readUInt24LE(buf: Buffer, off: number): number {
    return buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16);
}

/** Detect clearly non-image text payloads (e.g. HTTP 200 HTML error page or JSON). */
function detectNonImageText(buf: Buffer): string | null {
    const sample = buf.subarray(0, Math.min(buf.length, 512)).toString('utf8').trimStart();
    if (!sample) return null;
    if (/^<!doctype\s+html\b/i.test(sample) || /^<html[\s>]/i.test(sample) || /^<(?:head|body|title|h1|div|p|script)\b/i.test(sample)) {
        return 'text/html';
    }
    if ((sample.startsWith('{') || sample.startsWith('[')) && /^[\s\x20-\x7e\r\n\t]+$/.test(sample.slice(0, 128))) {
        return 'application/json';
    }
    if (/^<\?xml\b/i.test(sample) && !/<svg[\s>]/i.test(sample)) {
        return 'application/xml';
    }
    return null;
}

/** Quick magic-byte extension sniffer (used by media materialization). */
export function sniffImageExt(buf: Buffer): string | undefined {
    if (buf.length < 4) return undefined;
    if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
        && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'png';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
    if (buf.length >= 6 && (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a')) return 'gif';
    if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
    if (buf[0] === 0x42 && buf[1] === 0x4d) return 'bmp';
    if ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00)
        || (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a)) return 'tiff';
    if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) return 'ico';
    if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
        const brand = buf.subarray(8, 12).toString('ascii');
        if (brand === 'avif' || brand === 'avis') return 'avif';
        if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'heis'].includes(brand)) return 'heic';
    }
    if ((buf[0] === 0xff && buf[1] === 0x0a)
        || (buf.length >= 12 && buf.subarray(0, 12).equals(Buffer.from([0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a])))) {
        return 'jxl';
    }
    if (buf.length >= 12 && buf.subarray(0, 8).equals(Buffer.from([0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20]))) return 'jp2';
    const head = buf.subarray(0, Math.min(buf.length, 512)).toString('utf8').trimStart();
    if (/^(?:<\?xml[\s\S]{0,256})?<svg[\s>]/i.test(head)) return 'svg';
    return undefined;
}

/** Parse EXIF Orientation tag (0x0112) from a JPEG APP1 segment payload (after length bytes). */
function parseExifOrientation(app1: Buffer): number {
    if (app1.length < 14 || app1.subarray(0, 6).toString('ascii') !== 'Exif\0\0') return 1;
    const tiffOff = 6;
    const bo = app1.subarray(tiffOff, tiffOff + 2).toString('ascii');
    const le = bo === 'II';
    if (!le && bo !== 'MM') return 1;
    const read16 = (o: number) => le ? app1.readUInt16LE(o) : app1.readUInt16BE(o);
    const read32 = (o: number) => le ? app1.readUInt32LE(o) : app1.readUInt32BE(o);
    if (read16(tiffOff + 2) !== 42) return 1;
    const ifd0 = tiffOff + read32(tiffOff + 4);
    if (ifd0 + 2 > app1.length) return 1;
    const entries = read16(ifd0);
    for (let i = 0; i < entries; i++) {
        const entryOff = ifd0 + 2 + i * 12;
        if (entryOff + 12 > app1.length) break;
        const tag = read16(entryOff);
        if (tag === 0x0112) {
            const val = read16(entryOff + 8);
            return val >= 1 && val <= 8 ? val : 1;
        }
    }
    return 1;
}

/** Inspect JPEG SOF markers, color components, precision, and EXIF orientation. */
function inspectJpeg(buf: Buffer): ImageInspection {
    let width = 0;
    let height = 0;
    let orientation = 1;
    let jpegComponents: number | undefined;
    let jpegPrecision: number | undefined;
    let jpegSofMarker: number | undefined;

    let off = 2;
    while (off + 2 <= buf.length) {
        // Skip any non-0xFF padding or repeated 0xFF fill bytes.
        while (off < buf.length && buf[off] !== 0xff) off++;
        while (off < buf.length && buf[off] === 0xff) off++;
        if (off >= buf.length) break;
        const marker = buf[off++];

        // Standalone markers (no length field): RST0..7, SOI, EOI, TEM, stuffed 0x00.
        if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
        if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS (scan data follows)

        if (off + 2 > buf.length) break;
        const segLen = buf.readUInt16BE(off);
        if (segLen < 2 || off + segLen > buf.length) break;

        if (marker === 0xe1 && orientation === 1) {
            orientation = parseExifOrientation(buf.subarray(off + 2, off + segLen));
        } else if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
            if (segLen >= 8 && off + 8 <= buf.length) {
                jpegSofMarker = marker;
                jpegPrecision = buf[off + 2];
                height = buf.readUInt16BE(off + 3);
                width = buf.readUInt16BE(off + 5);
                jpegComponents = buf[off + 7];
            }
        }
        off += segLen;
    }

    return {
        format: 'jpg',
        animated: false,
        hasAlpha: false,
        width,
        height,
        orientation,
        jpegComponents,
        jpegPrecision,
        jpegSofMarker,
    };
}

/** Inspect PNG IHDR and detect APNG via acTL chunk before IDAT. */
function inspectPng(buf: Buffer): ImageInspection {
    let width = 0;
    let height = 0;
    let bitDepth = 8;
    let colorType = 2;
    let animated = false;
    let hasAlpha = false;

    let off = 8;
    while (off + 12 <= buf.length) {
        const len = buf.readUInt32BE(off);
        const type = buf.subarray(off + 4, off + 8).toString('ascii');
        const dataOff = off + 8;
        if (dataOff + len + 4 > buf.length) break;

        if (type === 'IHDR' && len >= 13) {
            width = buf.readUInt32BE(dataOff);
            height = buf.readUInt32BE(dataOff + 4);
            bitDepth = buf[dataOff + 8];
            colorType = buf[dataOff + 9];
            hasAlpha = colorType === 4 || colorType === 6;
        } else if (type === 'tRNS') {
            hasAlpha = true;
        } else if (type === 'acTL' && len >= 4) {
            const numFrames = buf.readUInt32BE(dataOff);
            if (numFrames > 1) animated = true;
        } else if (type === 'IDAT') {
            break; // acTL must appear before IDAT per APNG spec
        }
        off = dataOff + len + 4;
    }

    return {
        format: animated ? 'apng' : 'png',
        animated,
        hasAlpha,
        width,
        height,
        orientation: 1,
        pngBitDepth: bitDepth,
    };
}

/** Inspect GIF logical screen dimensions and frame count. */
function inspectGif(buf: Buffer): ImageInspection {
    const width = buf.length >= 10 ? buf.readUInt16LE(6) : 0;
    const height = buf.length >= 10 ? buf.readUInt16LE(8) : 0;
    return {
        format: 'gif',
        animated: true,
        hasAlpha: true,
        width,
        height,
        orientation: 1,
    };
}

/** Inspect WebP RIFF chunks for dimensions, alpha, lossless, and animation. */
function inspectWebp(buf: Buffer): ImageInspection {
    let width = 0;
    let height = 0;
    let animated = false;
    let hasAlpha = false;
    let webpLossless = false;
    let anmfCount = 0;

    let off = 12;
    while (off + 8 <= buf.length) {
        const fourcc = buf.subarray(off, off + 4).toString('ascii');
        const size = buf.readUInt32LE(off + 4);
        const dataOff = off + 8;
        if (dataOff + size > buf.length) break;

        if (fourcc === 'VP8X' && size >= 10) {
            const flags = buf[dataOff];
            if (flags & 0x02) animated = true;
            if (flags & 0x10) hasAlpha = true;
            width = readUInt24LE(buf, dataOff + 4) + 1;
            height = readUInt24LE(buf, dataOff + 7) + 1;
        } else if (fourcc === 'ANIM') {
            animated = true;
        } else if (fourcc === 'ANMF') {
            animated = true;
            anmfCount++;
        } else if (fourcc === 'ALPH') {
            hasAlpha = true;
        } else if (fourcc === 'VP8L' && size >= 5 && buf[dataOff] === 0x2f) {
            webpLossless = true;
            const bits = buf.readUInt32LE(dataOff + 1);
            if (!width) width = (bits & 0x3fff) + 1;
            if (!height) height = ((bits >> 14) & 0x3fff) + 1;
            if ((bits >> 28) & 1) hasAlpha = true;
        } else if (fourcc === 'VP8 ' && size >= 10) {
            if (buf[dataOff + 3] === 0x9d && buf[dataOff + 4] === 0x01 && buf[dataOff + 5] === 0x2a) {
                if (!width) width = buf.readUInt16LE(dataOff + 6) & 0x3fff;
                if (!height) height = buf.readUInt16LE(dataOff + 8) & 0x3fff;
            }
        }
        off = dataOff + size + (size & 1);
    }

    return {
        format: 'webp',
        animated: animated && anmfCount !== 1,
        hasAlpha,
        width,
        height,
        orientation: 1,
        webpLossless,
        webpFrameCount: anmfCount,
    };
}

/** Inspect ISOBMFF (AVIF / HEIC / HEIF) brands. */
function inspectIsobmff(buf: Buffer): ImageInspection {
    const ftypSize = buf.readUInt32BE(0);
    const major = buf.subarray(8, 12).toString('ascii');
    const brands = new Set<string>([major]);
    for (let off = 16; off + 4 <= Math.min(buf.length, ftypSize); off += 4) {
        brands.add(buf.subarray(off, off + 4).toString('ascii'));
    }
    const isAvis = brands.has('avis');
    const isAvif = isAvis || brands.has('avif');
    const isHeif = !isAvif && (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'heis'].some((b) => brands.has(b)));
    const hasAlpha = buf.includes('auxiliary:alpha') || buf.includes('auxid:1');
    return {
        format: isAvif ? 'avif' : isHeif ? 'heif' : 'unknown',
        animated: isAvis || brands.has('msf1'),
        hasAlpha,
        width: 0,
        height: 0,
        orientation: 1,
    };
}

/** Deeply inspect an image buffer strictly from its magic bytes and headers. */
export function inspectImage(buf: Buffer): ImageInspection {
    if (!buf.length) throw new Error('empty image data');
    const nonImg = detectNonImageText(buf);
    if (nonImg) {
        throw new Error(`invalid image data (got ${nonImg}, not an image)`);
    }

    if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
        && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
        return inspectPng(buf);
    }
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
        return inspectJpeg(buf);
    }
    if (buf.length >= 6 && (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a')) {
        return inspectGif(buf);
    }
    if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
        return inspectWebp(buf);
    }
    if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
        return inspectIsobmff(buf);
    }
    if (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
        return {
            format: 'bmp',
            animated: false,
            hasAlpha: false,
            width: Math.abs(buf.readInt32LE(18)),
            height: Math.abs(buf.readInt32LE(22)),
            orientation: 1,
        };
    }
    if (buf.length >= 4 && ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00)
        || (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a))) {
        return { format: 'tiff', animated: false, hasAlpha: true, width: 0, height: 0, orientation: 1 };
    }
    if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) {
        return { format: 'ico', animated: false, hasAlpha: true, width: 0, height: 0, orientation: 1 };
    }
    if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0x0a)
        || (buf.length >= 12 && buf.subarray(0, 12).equals(Buffer.from([0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a]))))) {
        return { format: 'jxl', animated: false, hasAlpha: true, width: 0, height: 0, orientation: 1 };
    }
    if (buf.length >= 12 && buf.subarray(0, 8).equals(Buffer.from([0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20]))) {
        return { format: 'jp2', animated: false, hasAlpha: true, width: 0, height: 0, orientation: 1 };
    }
    const head = buf.subarray(0, Math.min(buf.length, 512)).toString('utf8').trimStart();
    if (/^(?:<\?xml[\s\S]{0,256})?<svg[\s>]/i.test(head)) {
        return { format: 'svg', animated: false, hasAlpha: true, width: 0, height: 0, orientation: 1 };
    }
    return { format: 'unknown', animated: false, hasAlpha: true, width: 0, height: 0, orientation: 1 };
}

/** Run ffmpeg, optionally piping stdin and capturing stdout as a Buffer. */
function runFfmpeg(args: string[], stdinBuf?: Buffer, timeoutMs = 45_000): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const child = execFile(
            'ffmpeg',
            args,
            { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs },
            (err, stdout, stderr) => {
                if (err) {
                    const detail = stderr ? String(stderr).trim().slice(0, 240) : err.message;
                    const wrapped = new Error(`ffmpeg failed: ${detail || err.message}`) as Error & { code?: unknown };
                    wrapped.code = (err as NodeJS.ErrnoException).code;
                    reject(wrapped);
                    return;
                }
                resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
            },
        );
        if (stdinBuf && child.stdin) {
            child.stdin.on('error', () => { /* handled via child exit */ });
            child.stdin.end(stdinBuf);
        }
    });
}

function orientationToFilter(orientation: number): string | null {
    switch (orientation) {
        case 2: return 'hflip';
        case 3: return 'hflip,vflip';
        case 4: return 'vflip';
        case 5: return 'transpose=0';
        case 6: return 'transpose=1';
        case 7: return 'transpose=3';
        case 8: return 'transpose=2';
        default: return null;
    }
}

interface WebpAnimFrame {
    x: number;
    y: number;
    width: number;
    height: number;
    durationMs: number;
    disposeToBg: boolean;
    noBlend: boolean;
    /** Standalone valid single-frame RIFF WEBP buffer decodable by ffmpeg. */
    singleFrameWebp: Buffer;
}

interface ParsedWebpAnim {
    canvasWidth: number;
    canvasHeight: number;
    bgRgba: [number, number, number, number];
    loopCount: number;
    frames: WebpAnimFrame[];
}

/** Wrap an ANMF frame's inner sub-chunks into a valid single-frame RIFF WEBP. */
function wrapWebpFrame(payload: Buffer, w: number, h: number): Buffer {
    // Check if ALPH chunk is present; if so, prepend VP8X with alpha flag so
    // ffmpeg's single-frame webp decoder recognizes the alpha channel.
    let hasAlph = false;
    let off = 0;
    while (off + 8 <= payload.length) {
        const fourcc = payload.subarray(off, off + 4).toString('ascii');
        const size = payload.readUInt32LE(off + 4);
        if (fourcc === 'ALPH') {
            hasAlph = true;
            break;
        }
        off += 8 + size + (size & 1);
    }

    const parts: Buffer[] = [];
    if (hasAlph) {
        const vp8x = Buffer.alloc(18);
        vp8x.write('VP8X', 0, 'ascii');
        vp8x.writeUInt32LE(10, 4);
        vp8x[8] = 0x10; // ALPHA flag
        const w1 = Math.max(0, w - 1);
        const h1 = Math.max(0, h - 1);
        vp8x[12] = w1 & 0xff;
        vp8x[13] = (w1 >> 8) & 0xff;
        vp8x[14] = (w1 >> 16) & 0xff;
        vp8x[15] = h1 & 0xff;
        vp8x[16] = (h1 >> 8) & 0xff;
        vp8x[17] = (h1 >> 16) & 0xff;
        parts.push(vp8x);
    }
    parts.push(payload);
    // Pad odd payload length to even RIFF boundary if needed.
    const bodyLen = parts.reduce((sum, p) => sum + p.length, 0);
    const pad = bodyLen & 1 ? Buffer.alloc(1) : Buffer.alloc(0);
    const riff = Buffer.alloc(12);
    riff.write('RIFF', 0, 'ascii');
    riff.writeUInt32LE(4 + bodyLen + pad.length, 4);
    riff.write('WEBP', 8, 'ascii');
    return Buffer.concat([riff, ...parts, pad]);
}

/** Parse animated WebP RIFF container into canvas metadata + individual frames. */
function parseWebpAnimation(buf: Buffer): ParsedWebpAnim {
    let canvasWidth = 0;
    let canvasHeight = 0;
    let bgRgba: [number, number, number, number] = [0, 0, 0, 0];
    let loopCount = 0;
    const frames: WebpAnimFrame[] = [];

    let off = 12;
    while (off + 8 <= buf.length) {
        const fourcc = buf.subarray(off, off + 4).toString('ascii');
        const size = buf.readUInt32LE(off + 4);
        const dataOff = off + 8;
        if (dataOff + size > buf.length) break;

        if (fourcc === 'VP8X' && size >= 10) {
            canvasWidth = readUInt24LE(buf, dataOff + 4) + 1;
            canvasHeight = readUInt24LE(buf, dataOff + 7) + 1;
        } else if (fourcc === 'ANIM' && size >= 6) {
            // ANIM background color is 32-bit BGRA (little-endian: B, G, R, A).
            bgRgba = [buf[dataOff + 2], buf[dataOff + 1], buf[dataOff], buf[dataOff + 3]];
            loopCount = buf.readUInt16LE(dataOff + 4);
        } else if (fourcc === 'ANMF' && size > 16) {
            const x = readUInt24LE(buf, dataOff) * 2;
            const y = readUInt24LE(buf, dataOff + 3) * 2;
            const width = readUInt24LE(buf, dataOff + 6) + 1;
            const height = readUInt24LE(buf, dataOff + 9) + 1;
            const durationMs = readUInt24LE(buf, dataOff + 12);
            const flags = buf[dataOff + 15];
            const disposeToBg = Boolean(flags & 0x01);
            const noBlend = Boolean(flags & 0x02);
            const payload = buf.subarray(dataOff + 16, dataOff + size);
            frames.push({
                x,
                y,
                width,
                height,
                durationMs,
                disposeToBg,
                noBlend,
                singleFrameWebp: wrapWebpFrame(payload, width, height),
            });
        }
        off = dataOff + size + (size & 1);
    }

    if (!frames.length) throw new Error('animated WebP contains no ANMF frames');
    if (!canvasWidth) canvasWidth = Math.max(...frames.map((f) => f.x + f.width));
    if (!canvasHeight) canvasHeight = Math.max(...frames.map((f) => f.y + f.height));
    return { canvasWidth, canvasHeight, bgRgba, loopCount, frames };
}

/** Alpha-composite a decoded RGBA frame onto the canvas in-place. */
function compositeFrame(
    canvas: Buffer,
    canvasW: number,
    canvasH: number,
    frameRgba: Buffer,
    fx: number,
    fy: number,
    fw: number,
    fh: number,
    noBlend: boolean,
): void {
    const maxY = Math.min(fh, canvasH - fy);
    const maxX = Math.min(fw, canvasW - fx);
    for (let row = 0; row < maxY; row++) {
        const dstRowOff = ((fy + row) * canvasW + fx) * 4;
        const srcRowOff = row * fw * 4;
        for (let col = 0; col < maxX; col++) {
            const s = srcRowOff + col * 4;
            const d = dstRowOff + col * 4;
            const sa = frameRgba[s + 3];
            if (noBlend || sa === 255) {
                canvas[d] = frameRgba[s];
                canvas[d + 1] = frameRgba[s + 1];
                canvas[d + 2] = frameRgba[s + 2];
                canvas[d + 3] = sa;
            } else if (sa > 0) {
                const da = canvas[d + 3];
                if (da === 0) {
                    canvas[d] = frameRgba[s];
                    canvas[d + 1] = frameRgba[s + 1];
                    canvas[d + 2] = frameRgba[s + 2];
                    canvas[d + 3] = sa;
                } else {
                    const saF = sa / 255;
                    const daF = da / 255;
                    const outA = saF + daF * (1 - saF);
                    canvas[d] = Math.round((frameRgba[s] * saF + canvas[d] * daF * (1 - saF)) / outA);
                    canvas[d + 1] = Math.round((frameRgba[s + 1] * saF + canvas[d + 1] * daF * (1 - saF)) / outA);
                    canvas[d + 2] = Math.round((frameRgba[s + 2] * saF + canvas[d + 2] * daF * (1 - saF)) / outA);
                    canvas[d + 3] = Math.round(outA * 255);
                }
            }
        }
    }
}

/** Clear a rectangular region of the RGBA canvas to the background color. */
function clearRect(
    canvas: Buffer,
    canvasW: number,
    canvasH: number,
    fx: number,
    fy: number,
    fw: number,
    fh: number,
    bgRgba: [number, number, number, number],
): void {
    const maxY = Math.min(fh, canvasH - fy);
    const maxX = Math.min(fw, canvasW - fx);
    const [r, g, b, a] = bgRgba;
    for (let row = 0; row < maxY; row++) {
        const dstRowOff = ((fy + row) * canvasW + fx) * 4;
        for (let col = 0; col < maxX; col++) {
            const d = dstRowOff + col * 4;
            canvas[d] = r;
            canvas[d + 1] = g;
            canvas[d + 2] = b;
            canvas[d + 3] = a;
        }
    }
}

/**
 * Convert an animated WebP buffer into an animated GIF via pure-TS ANMF
 * demuxing + RGBA canvas compositing + ffmpeg PAM concat + palettegen/paletteuse.
 * Works on ffmpeg 4/5/6/7+ (whose native webp decoder does not decode ANIM/ANMF).
 */
async function transcodeAnimatedWebpToGif(
    buf: Buffer,
    tempBase: string,
    maxGifBytes: number,
): Promise<Buffer> {
    const parsed = parseWebpAnimation(buf);
    const { canvasWidth: W, canvasHeight: H, bgRgba, loopCount } = parsed;
    if (W <= 0 || H <= 0 || W * H > 16_000_000) {
        throw new Error(`animated WebP dimensions out of bounds: ${W}x${H}`);
    }

    // Cap frame count by uniform subsampling if excessively long.
    let frames = parsed.frames;
    let step = 1;
    if (frames.length > MAX_ANIM_FRAMES) {
        step = Math.ceil(frames.length / MAX_ANIM_FRAMES);
    }

    // Decode individual single-frame WebPs with small bounded concurrency.
    const decodedFrames: Buffer[] = new Array(frames.length);
    const concurrency = 4;
    let cursor = 0;
    const worker = async (): Promise<void> => {
        while (true) {
            const idx = cursor++;
            if (idx >= frames.length) break;
            const fr = frames[idx];
            const rgba = await runFfmpeg(
                ['-v', 'error', '-f', 'webp_pipe', '-i', 'pipe:0', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'],
                fr.singleFrameWebp,
            );
            const expected = fr.width * fr.height * 4;
            if (rgba.length < expected) {
                throw new Error(`decoded WebP frame ${idx} truncated (${rgba.length} < ${expected})`);
            }
            decodedFrames[idx] = rgba;
        }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, frames.length) }, () => worker()));

    const workDir = fs.mkdtempSync(path.join(tempBase, 'katheryne-webp-'));
    try {
        const pamHeader = Buffer.from(`P7\nWIDTH ${W}\nHEIGHT ${H}\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n`);
        const canvas = Buffer.alloc(W * H * 4);
        // Initialize canvas with transparent black (or ANIM bg if opaque).
        if (bgRgba[3] > 0) clearRect(canvas, W, H, 0, 0, W, H, bgRgba);

        const concatLines: string[] = [];
        let emitted = 0;
        let accumMs = 0;
        let lastFile = '';

        for (let i = 0; i < frames.length; i++) {
            const fr = frames[i];
            compositeFrame(canvas, W, H, decodedFrames[i], fr.x, fr.y, fr.width, fr.height, fr.noBlend);
            accumMs += Math.max(20, fr.durationMs || 100);

            const emitThis = (i % step === 0) || (i === frames.length - 1);
            if (emitThis) {
                const name = `f${String(emitted).padStart(4, '0')}.pam`;
                fs.writeFileSync(path.join(workDir, name), Buffer.concat([pamHeader, canvas]));
                const durSec = Math.max(0.02, accumMs / 1000);
                concatLines.push(`file '${name}'`);
                concatLines.push(`duration ${durSec.toFixed(3)}`);
                lastFile = name;
                emitted++;
                accumMs = 0;
            }

            if (fr.disposeToBg) {
                clearRect(canvas, W, H, fr.x, fr.y, fr.width, fr.height, bgRgba);
            }
        }
        // FFmpeg concat demuxer requires repeating the final file so its duration takes effect.
        if (lastFile) concatLines.push(`file '${lastFile}'`);

        const listPath = path.join(workDir, 'list.txt');
        fs.writeFileSync(listPath, concatLines.join('\n') + '\n');

        const encodeGif = async (maxSide: number, fpsCap?: number): Promise<Buffer> => {
            const preFilters: string[] = [];
            if (fpsCap) preFilters.push(`fps=${fpsCap}`);
            if (Math.max(W, H) > maxSide) {
                preFilters.push(W >= H ? `scale=${maxSide}:-1:flags=lanczos` : `scale=-1:${maxSide}:flags=lanczos`);
            }
            const pre = preFilters.length ? `${preFilters.join(',')},` : '';
            const vf = `${pre}split[s0][s1];[s0]palettegen=stats_mode=diff:reserve_transparent=on[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle`;
            return await runFfmpeg([
                '-v', 'error',
                '-f', 'concat', '-safe', '0', '-i', listPath,
                '-vf', vf,
                '-loop', String(loopCount),
                '-f', 'gif', 'pipe:1',
            ]);
        };

        let gif = await encodeGif(MAX_ANIM_SIDE);
        if (gif.length > maxGifBytes) {
            gif = await encodeGif(540, 12);
        }
        return gif;
    } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
    }
}

/** Transcode an animated input (APNG / animated AVIF / broken GIF) to animated GIF. */
async function transcodeAnimatedToGif(
    buf: Buffer,
    inputExt: string,
    inputFormat: string | undefined,
    tempBase: string,
    maxGifBytes: number,
): Promise<Buffer> {
    const workDir = fs.mkdtempSync(path.join(tempBase, 'katheryne-anim-'));
    try {
        const inPath = path.join(workDir, `in.${inputExt}`);
        fs.writeFileSync(inPath, buf);

        const encodeGif = async (maxSide: number, fpsCap?: number): Promise<Buffer> => {
            const preFilters: string[] = [];
            if (fpsCap) preFilters.push(`fps=${fpsCap}`);
            preFilters.push(`scale='min(${maxSide},iw)':'min(${maxSide},ih)':force_original_aspect_ratio=decrease:flags=lanczos`);
            const vf = `${preFilters.join(',')},split[s0][s1];[s0]palettegen=stats_mode=diff:reserve_transparent=on[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle`;
            const args = ['-v', 'error'];
            if (inputFormat) args.push('-f', inputFormat);
            args.push('-i', inPath, '-vf', vf, '-loop', '0', '-f', 'gif', 'pipe:1');
            return await runFfmpeg(args);
        };

        let gif = await encodeGif(MAX_ANIM_SIDE);
        if (gif.length > maxGifBytes) {
            gif = await encodeGif(540, 12);
        }
        return gif;
    } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
    }
}

/** Transcode a static image (or first frame) into QQ-universal PNG or JPEG. */
async function transcodeStaticImage(
    buf: Buffer,
    inputExt: string,
    target: 'png' | 'jpg',
    tempBase: string,
    extraVf?: string | null,
): Promise<Buffer> {
    const workDir = fs.mkdtempSync(path.join(tempBase, 'katheryne-img-'));
    try {
        const inPath = path.join(workDir, `in.${inputExt}`);
        fs.writeFileSync(inPath, buf);
        const args = ['-v', 'error'];
        if (extraVf) args.push('-noautorotate');
        args.push('-i', inPath, '-frames:v', '1', '-map_metadata', '-1');

        const filters: string[] = [];
        if (extraVf) filters.push(extraVf);
        if (target === 'png') {
            filters.push('format=rgba');
            if (filters.length) args.push('-vf', filters.join(','));
            args.push('-f', 'image2pipe', '-vcodec', 'png', 'pipe:1');
        } else {
            filters.push('format=yuvj420p');
            if (filters.length) args.push('-vf', filters.join(','));
            args.push('-q:v', '2', '-f', 'mjpeg', 'pipe:1');
        }
        return await runFfmpeg(args);
    } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
    }
}

/**
 * Normalize an outgoing image buffer for maximum QQ client compatibility.
 *
 * Guarantees (when ffmpeg is available):
 * - True format detected strictly by magic bytes (ignores wrong extensions/MIME)
 * - Compatible standard JPEG / PNG / GIF fast-pass untouched with accurate
 *   picType (1000 / 1001 / 2000) and real pixel dimensions
 * - Animated WebP & APNG & animated AVIF -> animated GIF (picType 2000)
 * - Static WebP, AVIF, HEIC/HEIF, BMP, TIFF, SVG, ICO, JXL, JP2 -> PNG or JPEG
 * - CMYK JPEG, exotic SOF JPEG, EXIF-rotated JPEG -> upright sRGB JPEG
 * - 16-bit PNG -> 8-bit PNG
 */
export async function normalizeImageForQQ(
    buf: Buffer,
    options: NormalizeImageOptions = {},
): Promise<NormalizedImage> {
    const allowAnimation = options.allowAnimation ?? true;
    const tempBase = options.tempDir && fs.existsSync(options.tempDir) ? options.tempDir : os.tmpdir();
    const maxGifBytes = options.maxGifBytes ?? DEFAULT_MAX_GIF_BYTES;

    const info = inspectImage(buf);

    // 1. Fast pass-through for already-compatible GIF.
    if (info.format === 'gif' && allowAnimation && info.width > 0 && info.height > 0) {
        return {
            data: buf,
            ext: 'gif',
            picType: PIC_TYPE.GIF,
            width: info.width,
            height: info.height,
            animated: true,
            transcoded: false,
        };
    }

    // 2. Fast pass-through for already-compatible static PNG (<= 8-bit, valid IHDR).
    if (info.format === 'png' && !info.animated && (info.pngBitDepth ?? 8) <= 8 && info.width > 0 && info.height > 0) {
        return {
            data: buf,
            ext: 'png',
            picType: PIC_TYPE.PNG,
            width: info.width,
            height: info.height,
            animated: false,
            transcoded: false,
        };
    }

    // 3. Fast pass-through for standard upright 8-bit sRGB/grayscale JPEG.
    const isStandardJpegSof = info.jpegSofMarker === 0xc0 || info.jpegSofMarker === 0xc1 || info.jpegSofMarker === 0xc2;
    const isStandardJpeg = info.format === 'jpg'
        && info.width > 0 && info.height > 0
        && info.orientation === 1
        && (info.jpegComponents === 1 || info.jpegComponents === 3)
        && info.jpegPrecision === 8
        && isStandardJpegSof;
    if (isStandardJpeg) {
        return {
            data: buf,
            ext: 'jpg',
            picType: PIC_TYPE.JPEG,
            width: info.width,
            height: info.height,
            animated: false,
            transcoded: false,
        };
    }

    // 4. Transcode incompatible / animated non-GIF / exotic images via ffmpeg.
    try {
        // 4a. Animated WebP -> animated GIF (or static PNG/JPG if allowAnimation=false).
        if (info.format === 'webp' && info.animated) {
            if (allowAnimation) {
                const gif = await transcodeAnimatedWebpToGif(buf, tempBase, maxGifBytes);
                const outInfo = inspectGif(gif);
                return {
                    data: gif,
                    ext: 'gif',
                    picType: PIC_TYPE.GIF,
                    width: outInfo.width,
                    height: outInfo.height,
                    animated: true,
                    transcoded: true,
                    reason: 'animated-webp->gif',
                };
            }
            const parsed = parseWebpAnimation(buf);
            const target: 'png' | 'jpg' = info.hasAlpha ? 'png' : 'jpg';
            const out = await transcodeStaticImage(parsed.frames[0].singleFrameWebp, 'webp', target, tempBase);
            const outInfo = inspectImage(out);
            return {
                data: out,
                ext: target,
                picType: target === 'png' ? PIC_TYPE.PNG : PIC_TYPE.JPEG,
                width: outInfo.width,
                height: outInfo.height,
                animated: false,
                transcoded: true,
                reason: `animated-webp->${target}`,
            };
        }

        // 4b. Single-frame ANMF WebP (ffmpeg 5.x skips ANMF, so unwrap first frame).
        if (info.format === 'webp' && (info.webpFrameCount ?? 0) === 1) {
            const parsed = parseWebpAnimation(buf);
            const target: 'png' | 'jpg' = info.hasAlpha || info.webpLossless ? 'png' : 'jpg';
            const out = await transcodeStaticImage(parsed.frames[0].singleFrameWebp, 'webp', target, tempBase);
            const outInfo = inspectImage(out);
            return {
                data: out,
                ext: target,
                picType: target === 'png' ? PIC_TYPE.PNG : PIC_TYPE.JPEG,
                width: outInfo.width,
                height: outInfo.height,
                animated: false,
                transcoded: true,
                reason: `webp-anmf1->${target}`,
            };
        }

        // 4c. APNG -> animated GIF (or static PNG when allowAnimation=false).
        if (info.format === 'apng') {
            if (allowAnimation) {
                const gif = await transcodeAnimatedToGif(buf, 'png', 'apng', tempBase, maxGifBytes);
                const outInfo = inspectGif(gif);
                return {
                    data: gif,
                    ext: 'gif',
                    picType: PIC_TYPE.GIF,
                    width: outInfo.width,
                    height: outInfo.height,
                    animated: true,
                    transcoded: true,
                    reason: 'apng->gif',
                };
            }
            const png = await transcodeStaticImage(buf, 'png', 'png', tempBase);
            const outInfo = inspectPng(png);
            return {
                data: png,
                ext: 'png',
                picType: PIC_TYPE.PNG,
                width: outInfo.width,
                height: outInfo.height,
                animated: false,
                transcoded: true,
                reason: 'apng->png',
            };
        }

        // 4d. Animated AVIF/HEIF sequence -> animated GIF.
        if ((info.format === 'avif' || info.format === 'heif') && info.animated && allowAnimation) {
            const gif = await transcodeAnimatedToGif(buf, info.format === 'avif' ? 'avif' : 'heic', undefined, tempBase, maxGifBytes);
            const outInfo = inspectGif(gif);
            return {
                data: gif,
                ext: 'gif',
                picType: PIC_TYPE.GIF,
                width: outInfo.width,
                height: outInfo.height,
                animated: true,
                transcoded: true,
                reason: `animated-${info.format}->gif`,
            };
        }

        // 4e. GIF requiring re-encode (broken header or static-only avatar request).
        if (info.format === 'gif') {
            if (allowAnimation) {
                const gif = await transcodeAnimatedToGif(buf, 'gif', 'gif', tempBase, maxGifBytes);
                const outInfo = inspectGif(gif);
                return {
                    data: gif,
                    ext: 'gif',
                    picType: PIC_TYPE.GIF,
                    width: outInfo.width,
                    height: outInfo.height,
                    animated: true,
                    transcoded: true,
                    reason: 'gif-repair->gif',
                };
            }
            const png = await transcodeStaticImage(buf, 'gif', 'png', tempBase);
            const outInfo = inspectPng(png);
            return {
                data: png,
                ext: 'png',
                picType: PIC_TYPE.PNG,
                width: outInfo.width,
                height: outInfo.height,
                animated: false,
                transcoded: true,
                reason: 'gif->png',
            };
        }

        // 4f. Exotic / CMYK / EXIF-rotated JPEG -> upright sRGB JPEG.
        if (info.format === 'jpg') {
            const vf = orientationToFilter(info.orientation);
            const jpg = await transcodeStaticImage(buf, 'jpg', 'jpg', tempBase, vf);
            const outInfo = inspectJpeg(jpg);
            const reasons: string[] = [];
            if (info.jpegComponents === 4) reasons.push('cmyk');
            if (info.orientation > 1) reasons.push(`exif-orient-${info.orientation}`);
            if (info.jpegPrecision && info.jpegPrecision !== 8) reasons.push(`${info.jpegPrecision}bit`);
            if (!isStandardJpegSof) reasons.push('exotic-sof');
            if (!info.width || !info.height) reasons.push('repair');
            return {
                data: jpg,
                ext: 'jpg',
                picType: PIC_TYPE.JPEG,
                width: outInfo.width,
                height: outInfo.height,
                animated: false,
                transcoded: true,
                reason: `jpg(${reasons.join(',') || 'norm'})->jpg`,
            };
        }

        // 4g. 16-bit / malformed PNG -> standard 8-bit PNG.
        if (info.format === 'png') {
            const png = await transcodeStaticImage(buf, 'png', 'png', tempBase);
            const outInfo = inspectPng(png);
            return {
                data: png,
                ext: 'png',
                picType: PIC_TYPE.PNG,
                width: outInfo.width,
                height: outInfo.height,
                animated: false,
                transcoded: true,
                reason: `png(${info.pngBitDepth ?? '?'}bit)->png`,
            };
        }

        // 4h. Static WebP, AVIF, HEIC/HEIF, BMP, TIFF, SVG, ICO, JXL, JP2, unknown.
        const usePng = info.format === 'svg'
            || info.format === 'ico'
            || info.format === 'bmp'
            || info.format === 'tiff'
            || ((info.format === 'avif' || info.format === 'heif') && info.hasAlpha)
            || (info.format === 'webp' && (info.hasAlpha || info.webpLossless))
            || info.format === 'unknown';
        const target: 'png' | 'jpg' = usePng ? 'png' : 'jpg';
        const inExt = info.format === 'unknown' ? 'img'
            : info.format === 'heif' ? 'heic'
            : info.format;
        const out = await transcodeStaticImage(buf, inExt, target, tempBase);
        const outInfo = inspectImage(out);
        if (outInfo.width <= 0 || outInfo.height <= 0) {
            throw new Error(`transcoded image has invalid dimensions (${outInfo.width}x${outInfo.height})`);
        }
        return {
            data: out,
            ext: target,
            picType: target === 'png' ? PIC_TYPE.PNG : PIC_TYPE.JPEG,
            width: outInfo.width,
            height: outInfo.height,
            animated: false,
            transcoded: true,
            reason: `${info.format}->${target}`,
        };
    } catch (err) {
        const e = err as Error & { code?: unknown };
        // If ffmpeg is simply not installed on a bare-metal host, degrade gracefully
        // for formats that QQ at least partially accepts natively.
        if (e.code === 'ENOENT') {
            if (info.format === 'jpg' || info.format === 'png' || info.format === 'gif' || info.format === 'webp' || info.format === 'bmp') {
                const fallbackExt = info.format;
                const fallbackType = info.format === 'jpg' ? PIC_TYPE.JPEG
                    : info.format === 'png' ? PIC_TYPE.PNG
                    : info.format === 'gif' ? PIC_TYPE.GIF
                    : info.format === 'webp' ? PIC_TYPE.WEBP
                    : PIC_TYPE.BMP;
                console.error(`[katheryne] ffmpeg not found; sending ${info.format} without compatibility transcode`);
                return {
                    data: buf,
                    ext: fallbackExt,
                    picType: fallbackType,
                    width: info.width,
                    height: info.height,
                    animated: info.animated,
                    transcoded: false,
                    reason: 'no-ffmpeg-fallback',
                };
            }
            throw new Error(`image format "${info.format}" requires ffmpeg for QQ compatibility transcode, but ffmpeg was not found`);
        }
        throw err;
    }
}
