/**
 * Boot-guard integration tests.
 *
 * The boot guard is a plain IIFE bundled by build-runtime.mjs into
 * dist/boot-guard.js; we eval it in a mocked webview environment (same
 * harness pattern as the runtime spec) and assert the routing behavior.
 */
import { describe, it, expect, vi, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BOOT_GUARD_PATH = join(
	dirname(fileURLToPath(import.meta.url)),
	"../../.build/shell/boot-guard.js",
);

let BOOT_GUARD_SOURCE: string;
beforeAll(() => {
	BOOT_GUARD_SOURCE = readFileSync(BOOT_GUARD_PATH, "utf-8");
});

const SERVER_URL_KEY = "solander-server-url";

interface BootEnv {
	env: Record<string, unknown>;
	localStorage: Map<string, string>;
	replace: ReturnType<typeof vi.fn>;
	reload: ReturnType<typeof vi.fn>;
	body: { appendChild: ReturnType<typeof vi.fn> };
}

// The bundled boot-guard includes @aparajita/capacitor-secure-storage (via
// config.ts), whose registerPlugin() populates Capacitor.Plugins.SecureStorage
// at bundle-eval time. In this webview-less env the platform resolves to
// 'web', so the plugin's web implementation reads localStorage with the
// 'capacitor-storage_' prefix and JSON-encodes values — seed that instead of
// mocking the plugin object.
const SECURE_STORAGE_PREFIX = "capacitor-storage_";

function createBootEnv(opts: {
	serverUrl?: string | null;
	runtime?: { runtimeReady: boolean; runtimeError?: string | null } | null;
}): BootEnv {
	const localStorage = new Map<string, string>();
	if (opts.serverUrl !== undefined && opts.serverUrl !== null) {
		localStorage.set(
			SECURE_STORAGE_PREFIX + SERVER_URL_KEY,
			JSON.stringify(opts.serverUrl),
		);
	}
	const replace = vi.fn();
	const reload = vi.fn();
	const body = { appendChild: vi.fn() };

	const env: Record<string, unknown> = {
		localStorage: {
			getItem: (key: string) => localStorage.get(key) ?? null,
			setItem: (key: string, val: string) => localStorage.set(key, val),
			removeItem: (key: string) => localStorage.delete(key),
		},
		Capacitor: {
			Plugins: {},
		},
		window: {} as Record<string, unknown>,
		document: {
			body,
			createElement: vi.fn(() => ({
				style: {},
				textContent: "",
				appendChild: vi.fn(),
				addEventListener: vi.fn(),
				append: vi.fn(),
			})),
		},
		console: { log: vi.fn(), error: vi.fn(), warn: vi.fn() },
		setTimeout: (fn: () => void) => {
			// Execute polling ticks synchronously for deterministic tests.
			fn();
			return 0;
		},
		URL: globalThis.URL,
	};
	env.window = {
		location: { replace, reload },
		document: env.document,
	} as Record<string, unknown>;
	env.globalThis = env;

	if (opts.runtime !== undefined) {
		env.__SOLANDER_MOBILE__ = opts.runtime;
	}

	// The bundled code references `window`, `globalThis`, `localStorage`,
	// `document`, `console`, `setTimeout` — provide them as named params.
	const fn = new Function(
		"window",
		"globalThis",
		"localStorage",
		"document",
		"console",
		"setTimeout",
		BOOT_GUARD_SOURCE,
	);
	fn(
		env.window,
		env.globalThis,
		env.localStorage,
		env.document,
		env.console,
		env.setTimeout,
	);

	return { env, localStorage, replace, reload, body };
}

describe("boot-guard", () => {
	it("redirects to server-picker.html on first run (no stored URL)", async () => {
		const { replace } = createBootEnv({ serverUrl: null });
		// The guard's async IIFE resolves after microtasks.
		await new Promise((r) => setTimeout(r, 0));
		expect(replace).toHaveBeenCalledWith("server-picker.html");
	});

	it("mirrors a stored URL into localStorage and lets the SPA proceed", async () => {
		const { localStorage, replace, env } = createBootEnv({
			serverUrl: "https://chat.example.com",
			runtime: { runtimeReady: true },
		});
		await new Promise((r) => setTimeout(r, 0));
		expect(localStorage.get(SERVER_URL_KEY)).toBe("https://chat.example.com");
		expect(replace).not.toHaveBeenCalled();
		const body = (env.document as any).body;
		expect(body.appendChild).not.toHaveBeenCalled();
	});

	it("renders a diagnostic screen when the runtime reports an error", async () => {
		const { env, replace } = createBootEnv({
			serverUrl: "https://chat.example.com",
			runtime: {
				runtimeReady: false,
				runtimeError: "SecureStorage read failed",
			},
		});
		await new Promise((r) => setTimeout(r, 0));
		expect(replace).not.toHaveBeenCalled();
		const body = (env.document as any).body;
		expect(body.appendChild).toHaveBeenCalled();
	});

	it("renders a diagnostic screen when the runtime never appears", async () => {
		const { env } = createBootEnv({ serverUrl: "https://chat.example.com" });
		await new Promise((r) => setTimeout(r, 0));
		const body = (env.document as any).body;
		expect(body.appendChild).toHaveBeenCalled();
	});
});
