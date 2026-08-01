#!/usr/bin/env node

/**
 * Generate the placeholder app icon (1024x1024 blue-gradient PNG).
 *
 * Pure-Node PNG writer (zlib built-in) — no canvas dependency. The design is
 * an explicit placeholder, NOT a Chatto mark (upstream NOTICE forbids that):
 * a blue gradient with a simple white ring, matching the desktop placeholder
 * family. Replace via the "app icon replacement" GitHub issue before store
 * submission.
 *
 * Usage: node scripts/generate-icon.mjs [out.png] [size]
 */

import { deflateSync } from "node:zlib";
import { writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const OUT = resolve(
	ROOT,
	process.argv[2] ?? "src/shell/icon-source.png",
);
const SIZE = Number(process.argv[3] ?? 1024);

// Blue gradient stops (top-left #16213e → bottom-right #4a90d9).
const TOP = [0x16, 0x21, 0x3e];
const BOTTOM = [0x4a, 0x90, 0xd9];

function blend(a, b, t) {
	return [
		Math.round(a[0] + (b[0] - a[0]) * t),
		Math.round(a[1] + (b[1] - a[1]) * t),
		Math.round(a[2] + (b[2] - a[2]) * t),
	];
}

function crc32(buf) {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i++) {
		c ^= buf[i];
		for (let k = 0; k < 8; k++) {
			c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
	}
	return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length, 0);
	const typeBuf = Buffer.from(type, "ascii");
	const crcBuf = Buffer.alloc(4);
	crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
	return Buffer.concat([len, typeBuf, data, crcBuf]);
}

// --- Draw scanlines ---
const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1)); // filter byte per row
const cx = SIZE / 2;
const cy = SIZE / 2;
const ringR = SIZE * 0.28;
const ringW = SIZE * 0.07;

for (let y = 0; y < SIZE; y++) {
	const rowStart = y * (SIZE * 4 + 1);
	raw[rowStart] = 0; // filter: none
	for (let x = 0; x < SIZE; x++) {
		const t = (x + y) / (2 * SIZE - 2);
		const [r, g, b] = blend(TOP, BOTTOM, t);
		const px = rowStart + 1 + x * 4;
		// White ring centered on the icon.
		const dist = Math.hypot(x - cx, y - cy);
		const onRing = Math.abs(dist - ringR) < ringW;
		const isRing = onRing;
		raw[px] = isRing ? 0xff : r;
		raw[px + 1] = isRing ? 0xff : g;
		raw[px + 2] = isRing ? 0xff : b;
		raw[px + 3] = 0xff;
	}
}

// --- Assemble PNG ---
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // color type RGBA
ihdr[10] = 0;
ihdr[11] = 0;
ihdr[12] = 0;

const png = Buffer.concat([
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	chunk("IHDR", ihdr),
	chunk("IDAT", deflateSync(raw, { level: 9 })),
	chunk("IEND", Buffer.alloc(0)),
]);

writeFileSync(OUT, png);
console.log(`[generate-icon] Wrote ${OUT} (${SIZE}x${SIZE} PNG, ${png.length} bytes)`);