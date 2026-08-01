#!/usr/bin/env node

/**
 * Build the Solander Mobile runtime and boot guard from TypeScript → IIFE JS.
 *
 * - src/shell/solander-mobile-runtime.ts → solander-mobile-runtime.js (IIFE)
 *   The runtime runs BEFORE the SPA's own deferred module scripts, so it must
 *   be a classic <script>, not an ES module.
 * - src/shell/boot-guard.ts → dist/boot-guard.js (IIFE)
 *   The boot guard checks SecureStorage for the server URL, mirrors it into
 *   localStorage for the runtime's synchronous getter, routes first-run users
 *   to server-picker.html, and renders a diagnostic state when the runtime
 *   failed to become ready. It is esbuild-bundled (per the U3 design) so the
 *   injected inline <script> does not need to import the SecureStorage ES
 *   module itself. Absent in early scaffolds, the build degrades gracefully.
 */

import { build } from "esbuild";
import { existsSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const SHELL = resolve(ROOT, "src", "shell");
// Bundles land in .build/shell/ — prepare-dist wipes dist/ during assembly,
// so dist/ is not a safe output location for the injected artifacts.
const STAGE = resolve(ROOT, ".build", "shell");
mkdirSync(STAGE, { recursive: true });

const RUNTIME_ENTRY = resolve(SHELL, "solander-mobile-runtime.ts");
const RUNTIME_OUT = resolve(SHELL, "solander-mobile-runtime.js");

const BOOT_GUARD_ENTRY = resolve(SHELL, "boot-guard.ts");
const BOOT_GUARD_OUT = resolve(STAGE, "boot-guard.js");

const PICKER_ENTRY = resolve(SHELL, "server-picker.ts");
const PICKER_OUT = resolve(STAGE, "server-picker.js");

const SETTINGS_ENTRY = resolve(SHELL, "settings.ts");
const SETTINGS_OUT = resolve(STAGE, "settings.js");

const shared = {
	bundle: true,
	format: "iife",
	target: "es2022",
	platform: "browser",
	minify: true,
	sourcemap: false,
	treeShaking: true,
	legalComments: "none",
	// The runtime and boot guard use window globals / Capacitor.Plugins
	// directly; no external deps to bundle.
	external: [],
};

if (existsSync(RUNTIME_ENTRY)) {
	await build({
		...shared,
		entryPoints: [RUNTIME_ENTRY],
		outfile: RUNTIME_OUT,
	});
	console.log(
		"[build-runtime] Built solander-mobile-runtime.js (IIFE) from TypeScript",
	);
} else {
	console.warn(
		"[build-runtime] solander-mobile-runtime.ts not found — skipping runtime build.",
	);
}

if (existsSync(BOOT_GUARD_ENTRY)) {
	await build({
		...shared,
		entryPoints: [BOOT_GUARD_ENTRY],
		outfile: BOOT_GUARD_OUT,
	});
	console.log(
		"[build-runtime] Built .build/shell/boot-guard.js (IIFE) from TypeScript",
	);
} else {
	console.warn(
		"[build-runtime] boot-guard.ts not found — skipping boot-guard build.",
	);
}

if (existsSync(PICKER_ENTRY)) {
	await build({
		...shared,
		entryPoints: [PICKER_ENTRY],
		format: "esm",
		outfile: PICKER_OUT,
	});
	console.log(
		"[build-runtime] Built .build/shell/server-picker.js (ESM) from TypeScript",
	);
} else {
	console.warn(
		"[build-runtime] server-picker.ts not found — skipping picker build.",
	);
}

if (existsSync(SETTINGS_ENTRY)) {
	await build({
		...shared,
		entryPoints: [SETTINGS_ENTRY],
		format: "esm",
		outfile: SETTINGS_OUT,
	});
	console.log(
		"[build-runtime] Built .build/shell/settings.js (ESM) from TypeScript",
	);
} else {
	console.warn(
		"[build-runtime] settings.ts not found — skipping settings build.",
	);
}
