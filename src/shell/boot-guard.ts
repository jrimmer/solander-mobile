/**
 * First-run boot guard — bundled by build-runtime.mjs into dist/boot-guard.js
 * and injected into the SPA's index.html BEFORE the runtime IIFE script.
 *
 * Responsibilities:
 *   1. Read the configured server URL from SecureStorage.
 *   2. If unset → redirect to server-picker.html (first-run).
 *   3. If set → mirror it into localStorage so the runtime's synchronous
 *      serverUrl getter can read it.
 *   4. After the runtime script has executed (script order guarantees it runs
 *      by the time our SecureStorage await resolves), verify the runtime
 *      became ready. If __SOLANDER_MOBILE__.runtimeError is set or
 *      runtimeReady stays false, render a diagnostic screen with the error
 *      message, a Retry action, and a "Change server" action.
 *
 * The SecureStorage read is async and the runtime IIFE is synchronous, so the
 * runtime ALWAYS executes before this guard's await resolves — the getter
 * stays lazy and there is no load-bearing injection-order race to fight.
 */
import { getServerUrl, SERVER_URL_KEY } from "../lib/config";

const TAG = "[boot-guard]";

function getSolanderGlobal(): {
	mobile?: boolean;
	runtimeReady?: boolean;
	runtimeError?: string | null;
} | null {
	return (
		((globalThis as Record<string, unknown>).__SOLANDER_MOBILE__ as {
			mobile?: boolean;
			runtimeReady?: boolean;
			runtimeError?: string | null;
		}) ?? null
	);
}

function waitForRuntime(timeoutMs = 3000): Promise<void> {
	return new Promise((resolve) => {
		const started = Date.now();
		const tick = () => {
			if (getSolanderGlobal()) {
				resolve();
				return;
			}
			if (Date.now() - started > timeoutMs) {
				resolve();
				return;
			}
			setTimeout(tick, 50);
		};
		tick();
	});
}

function showDiagnostic(message: string) {
	console.error(TAG, "runtime diagnostic:", message);
	try {
		// The guard runs from an injected <head> script — the parser may not
		// have reached <body> when this fires (review fix: the failure path
		// must not silently skip its own error UI).
		if (!document.body) {
			const waitForBody = () => {
				if (document.body) {
					renderDiagnostic(message);
				} else {
					setTimeout(waitForBody, 50);
				}
			};
			waitForBody();
			return;
		}
		renderDiagnostic(message);
	} catch (e) {
		console.error(TAG, "failed to render diagnostic:", e);
	}
}

function renderDiagnostic(message: string) {
	try {
		const overlay = document.createElement("div");
		overlay.style.cssText = [
			"position:fixed",
			"inset:0",
			"background:#1a1a2e",
			"color:#e0e0e0",
			"font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif",
			"display:flex",
			"align-items:center",
			"justify-content:center",
			"z-index:99999",
		].join(";");
		const box = document.createElement("div");
		box.style.cssText = "max-width:360px;text-align:center;padding:24px";
		const title = document.createElement("h1");
		title.textContent = "Solander couldn't start";
		title.style.cssText = "font-size:20px;margin-bottom:12px";
		const body = document.createElement("p");
		body.textContent = message;
		body.style.cssText =
			"font-size:14px;color:#a0a0b0;margin-bottom:20px;word-break:break-word";
		const retry = document.createElement("button");
		retry.textContent = "Retry";
		retry.style.cssText =
			"padding:10px 16px;margin:4px;border:none;border-radius:8px;background:#4a90d9;color:#fff;font-size:14px;min-height:44px";
		retry.addEventListener("click", () => window.location.reload());
		const changeServer = document.createElement("button");
		changeServer.textContent = "Change server";
		changeServer.style.cssText =
			"padding:10px 16px;margin:4px;border:1px solid #2a2a4e;border-radius:8px;background:transparent;color:#c0c0d0;font-size:14px;min-height:44px";
		changeServer.addEventListener("click", () =>
			window.location.replace("server-picker.html"),
		);
		box.append(title, body, retry, changeServer);
		overlay.appendChild(box);
		document.body.appendChild(overlay);
	} catch (e) {
		console.error(TAG, "failed to render diagnostic:", e);
	}
}

(async () => {
	try {
		const serverUrl = await getServerUrl();
		if (!serverUrl) {
			// First run — route to the picker before the SPA renders.
			window.location.replace("server-picker.html");
			return;
		}

		// Sync mirror for the runtime's synchronous getter.
		localStorage.setItem(SERVER_URL_KEY, serverUrl);

		// The runtime IIFE already executed (script order). Verify it became
		// ready; render a diagnostic screen if it failed.
		await waitForRuntime();
		const solander = getSolanderGlobal();
		if (!solander) {
			showDiagnostic(
				"The Solander runtime failed to load. The app cannot reach your server.",
			);
			return;
		}
		if (!solander.runtimeReady) {
			showDiagnostic(
				solander.runtimeError ||
					"The Solander runtime failed to initialize. Try again or change the server.",
			);
		}
	} catch (e) {
		console.error(TAG, "boot guard failed:", e);
		showDiagnostic(
			"Could not read your saved server. Retry, or change the server.",
		);
	}
})();
