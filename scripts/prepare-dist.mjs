#!/usr/bin/env node

/**
 * Prepare the Capacitor dist directory.
 *
 * Assembles dist/ with:
 *   dist/index.html          — the Chatto SPA (with boot guard + runtime injection)
 *   dist/server-picker.html  — first-run server URL entry form
 *   dist/settings.html       — settings UI (proxy URL, change server)
 *   dist/boot-guard.js       — esbuild-bundled boot guard (inlined into index.html)
 *   dist/_app/               — SvelteKit immutable assets
 *
 * The SPA must be at the root of dist/ (not a subdirectory) because
 * SvelteKit uses absolute paths (/_app/...) for its assets.
 *
 * Injection order is load-bearing: boot guard <script> first, then runtime
 * <script>, then the SPA's own deferred module scripts. The boot guard is
 * esbuild-bundled (scripts/build-runtime.mjs) so the inline <script> never
 * has to import the SecureStorage ES module itself.
 */

import {
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const VENDOR = resolve(ROOT, "vendor", "frontend");
const DIST = resolve(ROOT, "dist");
const SHELL = resolve(ROOT, "src", "shell");
const STAGE = resolve(ROOT, ".build", "shell");

// --- Step 1: Check if vendor build exists ---
const hasVendor = existsSync(VENDOR);

if (!hasVendor) {
	console.log(
		"[prepare-dist] No vendor build found — creating shell-only dist (dev mode).",
	);
}

// --- Step 2: Clean and recreate dist/ ---
if (existsSync(DIST)) {
	rmSync(DIST, { recursive: true });
}
mkdirSync(DIST, { recursive: true });

// --- Step 3: Copy the SPA build directly into dist/ (if vendor exists) ---
if (hasVendor) {
	cpSync(VENDOR, DIST, { recursive: true });

	// --- Step 4: Ensure dist/index.html exists ---
	const distIndex = resolve(DIST, "index.html");
	const dist200 = resolve(DIST, "200.html");

	if (existsSync(distIndex)) {
		console.log("[prepare-dist] index.html already exists.");
	} else if (existsSync(dist200)) {
		copyFileSync(dist200, distIndex);
		console.log("[prepare-dist] Copied 200.html -> index.html.");
	} else {
		console.error("[prepare-dist] Neither index.html nor 200.html found.");
		console.error(`[prepare-dist] Contents: ${readdirSync(DIST).join(", ")}`);
		process.exit(1);
	}

	// --- Step 5: Inject boot guard + runtime into index.html ---
	let spaHtml = readFileSync(distIndex, "utf-8");

	const bootGuardPath = resolve(STAGE, "boot-guard.js");
	const bootGuardJs = existsSync(bootGuardPath)
		? readFileSync(bootGuardPath, "utf-8")
		: null;
	const runtimeJsPath = resolve(SHELL, "solander-mobile-runtime.js");
	const runtimeJs = existsSync(runtimeJsPath)
		? readFileSync(runtimeJsPath, "utf-8")
		: null;

	if (bootGuardJs || runtimeJs) {
		const injectionScript = [
			bootGuardJs ? `<script>\n${bootGuardJs}\n</script>` : null,
			runtimeJs ? `<script>\n${runtimeJs}\n</script>` : null,
		]
			.filter(Boolean)
			.join("\n");

		const firstScript = spaHtml.indexOf("<script");
		if (firstScript !== -1) {
			spaHtml =
				spaHtml.slice(0, firstScript) +
				injectionScript +
				spaHtml.slice(firstScript);
			writeFileSync(distIndex, spaHtml, "utf-8");
			console.log(
				"[prepare-dist] Injected boot guard + runtime into index.html.",
			);
		} else {
			console.warn(
				"[prepare-dist] No <script> tag in index.html — injection skipped.",
			);
		}
	} else {
		console.warn(
			"[prepare-dist] Neither boot-guard.js nor runtime JS present — no injection.",
		);
	}
}

// --- Step 6: Copy shell files to dist/ ---
const shellFiles = ["server-picker.html", "settings.html"];
for (const file of shellFiles) {
	const src = resolve(SHELL, file);
	if (existsSync(src)) {
		copyFileSync(src, resolve(DIST, file));
		console.log(`[prepare-dist] Copied ${file} to dist/.`);
	} else {
		console.warn(`[prepare-dist] Shell file not found: ${file}`);
	}
}

// Copy the bundled shell page scripts (built by build-runtime.mjs).
const bundleFiles = ["server-picker.js", "settings.js"];
for (const file of bundleFiles) {
	const src = resolve(STAGE, file);
	if (existsSync(src)) {
		copyFileSync(src, resolve(DIST, file));
		console.log(`[prepare-dist] Copied ${file} to dist/.`);
	} else {
		console.warn(`[prepare-dist] Shell bundle not found: ${file}`);
	}
}

// --- Step 7: Create a fallback boot guard if no vendor build ---
if (!hasVendor) {
	const bootLoader = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Solander</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: #1a1a2e; color: #e0e0e0; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; }
    .loader { text-align: center; }
    .spinner { width: 32px; height: 32px; border: 3px solid #2a2a4e; border-top-color: #4a90d9; border-radius: 50%; animation: spin 0.8s linear infinite; margin: 0 auto 16px; }
    @keyframes spin { to { transform: rotate(360deg); } }
    p { color: #a0a0b0; font-size: 14px; }
  </style>
</head>
<body>
  <div class="loader">
    <div class="spinner"></div>
    <p>Starting Solander...</p>
  </div>
  <script>
    async function boot() {
      try {
        var Capacitor = window.Capacitor;
        var storage = Capacitor && Capacitor.Plugins && Capacitor.Plugins.SecureStorage;
        if (!storage) {
          window.location.replace('server-picker.html');
          return;
        }
        var url = await Promise.race([
          storage.get({ key: 'solander-server-url' }),
          new Promise(function(_, reject) { setTimeout(function() { reject(new Error('storage timeout')); }, 3000); })
        ]);
        if (url && url.value) {
          localStorage.setItem('solander-server-url', url.value);
          window.location.replace('index.html');
        } else {
          window.location.replace('server-picker.html');
        }
      } catch (e) {
        window.location.replace('server-picker.html');
      }
    }
    boot();
  </script>
</body>
</html>`;
	writeFileSync(resolve(DIST, "index.html"), bootLoader, "utf-8");
	console.log("[prepare-dist] Created fallback boot loader index.html.");
}

// --- Step 8: Verify ---
const required = ["index.html", "server-picker.html"];
for (const name of required) {
	if (!existsSync(resolve(DIST, name))) {
		console.warn(`[prepare-dist] Warning: expected asset not found: ${name}`);
	}
}

console.log("[prepare-dist] Dist ready for Capacitor.");
