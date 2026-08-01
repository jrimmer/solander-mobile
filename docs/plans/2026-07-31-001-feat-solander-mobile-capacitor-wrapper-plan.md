---
title: "Solander Mobile: Capacitor wrapper for Chatto + WS-Gateway push proxy"
type: feat
status: completed
date: 2026-07-31
---

# Solander Mobile: Capacitor wrapper for Chatto + WS-Gateway push proxy

## Summary

This plan builds **Solander Mobile**, a standalone iOS + Android app wrapping the
Chatto web frontend using Capacitor 7, and a companion **WS-Gateway push proxy**
server (Go) that delivers background push notifications via FCM (FCM-unified: Android
natively, iOS via FCM's APNs relay). The work is phased: Phase 1 ships a working app —
sign-in, chat, foreground
local notifications, and app badge — against a real Chatto server. Phase 2 adds the
push proxy and app-side push registration so users receive native push notifications
when the app is backgrounded or killed. Voice/video is explicitly out of scope for v1;
the plan leaves seams (WKWebView `getUserMedia` is viable on iOS unlike desktop Linux
WebKitGTK, but LiveKit integration is deferred to a follow-up).

---

## Problem Frame

Chatto's frontend is an Apache-2.0 SvelteKit SPA designed for the browser. On mobile,
the core experience (sign-in, chat, realtime) works in a WebView, but three browser
APIs the app depends on are dead under Capacitor's custom-scheme origin
(`capacitor://localhost` on iOS, `https://localhost` on Android): service workers,
the Push API, and CORS-bound fetch from the webview origin. A bare WebView wrapper
with no native value-add is also likely to be rejected by the Apple App Store review.

Solander Desktop (Tauri) already solved the webview-origin problem with a runtime
injection layer that overrides fetch, WebSocket, OAuth navigation, and the badge API.
That architecture ports in shape but not in code: Capacitor's plugin API differs from
Tauri's raw IPC, and mobile has new challenges — background WebSocket lifecycle
(iOS suspends the WKWebView, killing the socket), true push notifications requiring
a server-side proxy (Chatto's server only supports Web Push/VAPID, not FCM/APNs), and
App Store review scrutiny for wrapper apps.

### Why a native app (vs. mobile web / PWA)

The baseline this wrapper must beat is installing the Chatto SPA in a mobile browser,
where service workers and the Web Push API already work and the server already supports
Web Push/VAPID. The native app earns its keep on the specific beats the browser
baseline cannot deliver: push without a VAPID-configured server (via the WS-Gateway
proxy), a native app-icon badge, native OAuth sessions (ASWebAuthenticationSession /
Custom Tabs), background reliability (iOS suspends the browser tab but the app can
still receive push), and store presence. This value case is reused verbatim in the
README and store listing (U8/U12) and in any App Store Guideline 4.2 review response.

---

## Requirements

- **R1.** A standalone Capacitor 7 app (`solander-mobile` repo) wrapping the pinned
  Chatto frontend build, running on iOS and Android, consuming the frontend via an
  independent fetch script (not shared with Solander Desktop).
- **R2.** A fresh mobile-native runtime injection layer that makes the Chatto SPA work
  under Capacitor's webview origin: rewrites `capacitor://localhost` / `https://localhost`
  API calls and relative paths to the configured Chatto server URL, overrides WebSocket
  to rewrite realtime URLs to `wss://server`, stubs service worker registration, and
  bridges the badge API to native app badge.
- **R3.** A server-URL configuration flow: first-run entry screen, validation, secure
  persistence via Capacitor SecureStorage/Keychain, and runtime injection of the
  configured URL into the SPA before it loads.
- **R4.** OAuth sign-in via ASWebAuthenticationSession (iOS) / Chrome Custom Tabs
  (Android), intercepting the Chatto server's OAuth redirect to open in the native
  browser session and returning to the app via deep link or authentication session
  callback.
- **R5.** Working chat against a real Chatto server: ConnectRPC calls, realtime
  WebSocket messages, and message rendering all function end-to-end through the
  runtime layer.
- **R6.** Foreground local notifications and app badge driven by the Chatto SPA's
  realtime WebSocket events (notification_created, notification_dismissed), bridged
  to `@capacitor/local-notifications` and the native badge — compensating for the
  dead service-worker-based notification display path.
- **R7.** A WS-Gateway push proxy server (Go) that holds per-user, per-server
  WebSocket connections to Chatto servers, receives realtime notification events, and
  forwards them as push payloads to FCM (FCM-unified — one sender for both platforms)
  for users who have registered a device token.
- **R8.** App-side push registration: the app obtains an FCM device token via
  `@capacitor-firebase/messaging` (both platforms), registers it with the WS-Gateway
  proxy alongside the user's
  Chatto bearer token and server URL (all stored securely via Keychain), and receives
  foreground push deliveries via the plugin's notification listeners.
- **R9.** App Store / Play Store release readiness scaffolding: CI build workflow,
  README with build and attribution, LICENSE (Apache-2.0, matching the frontend's
  license), and a placeholder icon (not using Chatto marks per the upstream NOTICE).

---

## Scope Boundaries

- **No voice/video in v1.** LiveKit WebRTC is viable on mobile WebViews (iOS WKWebView
  supports `getUserMedia` since iOS 14.3; Android WebView with `onPermissionRequest`),
  unlike desktop Linux WebKitGTK. The plan leaves media-seam allowances (CSP
  `media-src`, entitlements, a media-abstraction module that throws unsupported) but
  defers LiveKit integration to a follow-up plan.
- **No upstream fork or behavioral frontend changes.** The Chatto SPA is consumed as a
  pinned build artifact; all adaptation happens in the runtime injection layer.
- **No auto-update.** App Store / Play Store handle updates natively; no Capacitor
  updater plugin in v1.
- **No desktop targets.** Solander Desktop (Tauri) covers desktop; this plan is mobile
  only.
- **No Chatto rebranding.** The wrapper has its own name (Solander) and icon; attribution
  to the Chatto team is prominent in the README per the upstream NOTICE.
- **No multi-server simultaneous push aggregation in v1.** The push proxy supports
  multiple servers per user but v1 foreground notifications and badge are per the
  active server; aggregate cross-server badge is deferred.

### Deferred to Follow-Up Work

- **Voice/video (LiveKit):** separate plan after v1 ships; requires WKWebView permission
  handling, Android `onPermissionRequest`, and screen-share (`getDisplayMedia`) testing.
- **Apple Developer Program / Google Play Console enrollment and signing:** v1 builds are
  unsigned/ad-hoc dev builds; store submission and signing-key management are a follow-up.
- **WS-Gateway deployment and scaling:** v1 proxy runs locally/single-instance; horizontal
  scaling, connection pooling, and multi-instance state (Redis for WS session affinity)
  are deferred.
- **Aggregate cross-server badge:** summing unread counts across all configured servers
  for the app badge is deferred to match Chatto's desktop per-server behavior first.
- **Keychain migration tooling:** if a user upgrades from a hypothetical plaintext build,
  no migration is needed (v1 starts with Keychain).

---

## Context & Research

### Relevant Code and Patterns

- **Solander Desktop runtime** (`chatto-desktop/src/shell/solander-runtime.ts`): the
  architectural blueprint. Eight sections — error guard, SW stub, fetch override
  (tauri-origin rewrite + relative-path prepend + external-https routing), WebSocket
  override, OAuth navigation interception (Location.href/assign/replace + window.open),
  deep-link callback routing, badge bridge, runtime-ready sentinel. The mobile runtime
  reuses these *patterns* but uses Capacitor plugins instead of raw Tauri IPC.
- **Solander Desktop fetch-frontend.mjs**: pins `chattocorp/chatto` at a tag, clones,
  runs `pnpm run build:frontend`, copies `apps/frontend/build` to `vendor/frontend`.
  The mobile version is independent (can pin a different tag) but structurally
  identical.
- **Solander Desktop prepare-dist.mjs**: copies SPA to `dist/` root (SvelteKit absolute
  paths require root placement), injects runtime + boot guard before the first `<script>`,
  handles `200.html` → `index.html` fallback. The mobile version does the same but
  injects the Capacitor runtime instead.
- **Chatto realtime proto** (`proto/chatto/realtime/v1/realtime.proto`): per-user
  authenticated WebSocket carrying protobuf frames; event types include
  `notification_created` (with `silent` flag, `notification_id`, `room_id`, `event_id`),
  `notification_dismissed`, `mention_notification`, `new_direct_message_notification`,
  `room_marked_as_read`. The WS-Gateway proxy consumes these events.
- **Chatto push proto** (`proto/chatto/api/v1/push_notifications.proto`):
  `PushNotificationService` with `Subscribe`/`Unsubscribe` RPCs accepting only Web Push
  fields (endpoint, p256dh, auth, user_agent) — no FCM/APNs device token fields. This is
  why a separate proxy is required.
- **Chatto notification-to-push seam** (`cli/internal/core/core.go`): in-process Go
  callbacks (`OnNotificationCreated`, `OnNotificationDismissed`) fired asynchronously,
  not an external HTTP webhook — so the proxy cannot tap into server-side events
  externally and must hold its own WebSocket connections.

### Institutional Learnings

- **Webview origin problem is universal across wrapper frameworks.** Tauri's
  `tauri://localhost` and Capacitor's `capacitor://localhost` (iOS) / `https://localhost`
  (Android) both break `window.location.origin`-derived API URLs and CORS. The runtime
  injection layer is the proven solution.
- **Service workers are dead under custom schemes.** Both `tauri://` and `capacitor://`
  cannot run service workers, so Chatto's entire SW-based notification display path
  (`self.registration.showNotification`) and badge coordination
  (`ServiceWorkerBadgeCoordinator`) are dead; foreground notifications must be bridged
  from the main thread.
- **Signal-byte streaming is Tauri-specific.** Solander Desktop's `tauriFetch` manually
  mirrors `@tauri-apps/plugin-http`'s signal-byte ReadableStream protocol. Capacitor's
  `CapacitorHttp` plugin, when enabled in `capacitor.config.ts`, globally patches
  `window.fetch` and `XMLHttpRequest` to use native HTTP — no manual IPC or signal-byte
  handling needed. This makes the mobile runtime a pure URL-rewriting fetch override,
  substantially simpler than desktop — pending the U1/U2 binary/streaming spike (see
  U5 and Risks).

### External References

- **Capacitor 7 HTTP plugin**: `CapacitorHttp` globally patches `window.fetch`/XHR when
  enabled via `capacitor.config.ts` `plugins.CapacitorHttp.enabled: true`, bypassing CORS
  on iOS/Android by routing through native HTTP libraries.
  ([capacitorjs.com/docs/apis/http](https://capacitorjs.com/docs/apis/http))
- **Capacitor WebView origins**: iOS = `capacitor://localhost`, Android = `https://localhost`
  (since Capacitor 6). ([ionic.io blog](https://ionic.io/blog/announcing-capacitor-5-beta))
- **`@capawesome/capacitor-oauth`**: supports OAuth 2.0/OIDC, PKCE, discovery, refresh
  tokens across iOS/Android/web; wraps ASWebAuthenticationSession (iOS) and Chrome Custom
  Tabs (Android). ([capawesome.io/docs/plugins/oauth](https://capawesome.io/docs/plugins/oauth))
- **`@aparajita/capacitor-secure-storage`**: maintained secure-storage plugin using iOS
  Keychain and Android EncryptedSharedPreferences.
  ([npmjs.com/package/@aparajita/capacitor-secure-storage](https://www.npmjs.com/package/@aparajita/capacitor-secure-storage))
- **`@capacitor/local-notifications`**: native local notifications; does NOT expose
  `setBadgeCount` for the app-icon badge (its `count` field limits repeated delivery only).
- **`@capacitor/app` lifecycle**: `appStateChange` listener reports active/inactive;
  iOS WKWebView suspends JS shortly after backgrounding, so in-page WebSocket cannot be
  relied upon to stay alive — drives the need for the WS-Gateway proxy.
  ([capacitorjs.com/docs/apis/app](https://capacitorjs.com/docs/apis/app))
- **Firebase Admin Go SDK**: `SendEachForMulticast` for FCM multicast (up to 500 tokens;
  `SendMulticast` is deprecated).
  ([firebase.google.com/docs/cloud-messaging/send/admin-sdk](https://firebase.google.com/docs/cloud-messaging/send/admin-sdk))
- **`github.com/sideshow/apns2`**: Go APNs HTTP/2 library supporting certificate and
  JWT token (`.p8`) authentication. ([github.com/sideshow/apns2](https://github.com/sideshow/apns2))

---

## Key Technical Decisions

- **Capacitor 7 (not Cordova, not React Native).** Accepted by the user. Capacitor is
  the natural wrapper for a web SPA — it loads the built frontend into a native WebView
  and exposes native capabilities via plugins, without rewriting the UI.
- **Standalone repo (`solander-mobile`), not a Chatto monorepo PR.** Chatto's
  `CONTRIBUTING.md` states the project is not accepting outside contributions, and the
  upstream frontend is Apache-2.0 (legal to wrap externally). Same rationale as Solander
  Desktop.
- **Independent fetch-frontend script (not shared with desktop).** The mobile repo pins
  its own Chatto tag, allowing it to lag or lead desktop independently. Structurally
  identical to desktop's script but a separate copy.
- **Fresh mobile-native runtime (not a port of `solander-runtime.ts`).** The desktop
  runtime is tightly coupled to Tauri's raw IPC (`window.__TAURI_INTERNALS__.invoke`,
  `plugin:http|fetch` three-step IPC with signal-byte streaming, `transformCallback` for
  events). Capacitor's plugin API is higher-level and ES-module-friendly, so a clean
  rewrite is faster and more maintainable than adapting the Tauri-specific code.
- **`CapacitorHttp` global fetch patch (enabled in `capacitor.config.ts`).** This is the
  biggest simplification vs desktop: instead of manually implementing the IPC streaming
  protocol, the mobile runtime enables CapacitorHttp to globally patch `window.fetch`,
  then layers a URL-rewriting override on top to route webview-origin and relative-path
  requests to the configured server. CORS is bypassed natively. **Caveat:** binary
  ConnectRPC bodies and streaming responses are NOT verified under this patch — U1/U2
  adds a binary round-trip spike; if it fails, `application/proto` requests are
  re-routed through `CapacitorHttp.request()` with base64 + `responseType: arraybuffer`
  (see Risks).
- **OAuth via native session with system-browser fallback (v1).** The plan
  originally chose `@capawesome/capacitor-oauth` for ASWebAuthenticationSession /
  Chrome Custom Tabs — but that package is NOT published on npm (verified against
  the registry with network available). v1 therefore ships the desktop-proven
  fallback: `@capacitor/browser` + `appUrlOpen` deep-link routing (implemented in
  `src/lib/oauth.ts`, callback state-validated). The plugin seam is
  `@capacitor-community/generic-oauth2` (^7.1.0, the community Capacitor-7 OAuth
  plugin) for the U4 spike against a real server; `oauth.ts`'s `openSession` is the
  swap point.
- **Capacitor SecureStorage/Keychain for all token storage in v1.** User decision (not
  the deferred-keychain approach used on desktop). App-side bearer tokens use secure
  storage from day one; the push proxy's per-user token store is an in-memory map in
  v1 (plaintext bearer tokens accepted as a documented v1 constraint — see U9), with
  at-rest protection (e.g., SQLCipher or OS-keychain-backed encryption) specified for
  the SQLite persistence follow-up.
- **WS-Gateway push proxy architecture (not Web Push Gateway).** The proxy holds per-user,
  per-server WebSocket connections to Chatto servers and forwards `notification_created`
  events to FCM. Chosen over a Web Push Gateway because it does NOT require the
  Chatto server to have VAPID configured (many self-hosted instances won't), has simpler
  crypto (no RFC 8291 decryption), and the WS protocol already carries all needed
  notification events. The proxy is primarily an iOS necessity (iOS cannot keep a WS
  alive in background); Android could theoretically use a foreground service but benefits
  from the proxy when the app is killed.
  **Push architecture (Path B / FCM-unified, user decision):** the proxy talks ONLY to
  FCM — Android natively, iOS via FCM's APNs relay (the APNs `.p8` key is uploaded to
  the Firebase console, never the proxy). One sender, one credential, one payload
  format. The APNs sender built during the offline execution (stdlib HTTP/2, ES256
  JWT) was removed in this migration; iOS app-side registration uses
  `@capacitor-firebase/messaging` (FCM tokens on both platforms), with the APNs token
  forwarding wired in `AppDelegate.swift`.
  **Trust boundary:** the proxy authenticates as the user (bearer token) on the realtime
  WS and receives the full event stream — a third-party trust relationship that must be
  explicit. v1 defaults to a user-configured proxy URL (self-hosted by the Chatto
  instance operator via the provided Docker deployment) rather than a vendor
  "well-known endpoint"; the default destination is surfaced in the registration UX
  rather than auto-registering silently on sign-in. The proxy discards non-notification
  frames at the earliest point, and token revocation/rotation is handled per U10/U11.
- **Go for the push proxy.** Matches the Chatto server's language, reuses protobuf type
  definitions from the Chatto proto files, and has a mature FCM integration (the
  stdlib HTTP implementation of the FCM v1 API replaced the Firebase Admin SDK
  dependency, which is unavailable offline; APNs is no longer needed in the proxy
  under FCM-unified).
- **Foreground notifications via `@capacitor/local-notifications` + badge via native.**
  Chatto's SPA calls `new Notification()` from the main thread for in-app notifications
  (the SW-based path is dead). Capacitor's local-notifications plugin handles this on
  mobile; the badge is set via the native app badge API
  (`@capawesome/capacitor-badge` — note: the `@capacitor/badge` package referenced in
  earlier drafts does NOT exist on npm; only the capawesome plugin is published).

---

## Open Questions

### Resolved During Planning

- **Does Capacitor support global fetch patching?** Yes — `CapacitorHttp.enabled: true`
  in `capacitor.config.ts` patches `window.fetch` and `XMLHttpRequest` globally on
  iOS/Android, routing through native HTTP. This eliminates the need for the manual
  IPC streaming protocol used in Solander Desktop.
- **Can the WS-Gateway receive notification events without server-side changes?** Yes —
  the realtime WS protocol is per-user authenticated and carries `notification_created`
  / `notification_dismissed` events. The proxy authenticates as the user (bearer token)
  and receives the same events the web client does.
- **Is the push proxy needed for Android?** Not strictly — Android could use a foreground
  service to keep the WS alive with local notifications. But the proxy benefits Android
  when the app is killed, and building one proxy for both platforms is simpler than two
  architectures. v1 ships the proxy for both.

### Deferred to Implementation

- **Exact `@capawesome/capacitor-oauth` provider configuration for Chatto's OAuth flow:**
  Chatto's server mediates OAuth (the server is the OAuth client redirecting back to the
  web client), so the provider config must match the server's `authorizeUrl` and
  `authProviders[].loginUrl` shape. The exact config (custom provider vs. generic OIDC)
  will be determined during the U4 OAuth spike against a real server.
- **WS-Gateway deployment target (host, TLS, domain):** v1 runs the proxy as a local/dev
  instance; production deployment (container, TLS, domain, scaling) is deferred. The
  app must support a configurable proxy URL (defaulting to a well-known endpoint).
- **APNs auth method (certificate vs. JWT `.p8` token) — RESOLVED by FCM-unified.** The
  proxy never touches APNs; the `.p8` APNs Auth Key is generated in the Apple Developer
  portal (Push Notifications capability) and uploaded in the Firebase console under
  Cloud Messaging → iOS app. No cert-expiry management in the proxy.
- **FCM project setup and `google-services.json` / `GoogleService-Info.plist` plumbing:**
  requires a Firebase project to be created; the Android gradle plugin applies
  conditionally (builds work without the JSON, push doesn't), and the iOS app needs
  `GoogleService-Info.plist` plus the APNs token forwarding already wired in
  `AppDelegate.swift`. Documented as a prerequisite in the push proxy unit.

---

## Output Structure

```
solander-mobile/
├── .github/workflows/
│   ├── ci.yml                          # vitest + cap sync + build check
│   └── release.yml                     # per-platform build (created in Phase 1; signing deferred)
├── android/                            # Capacitor Android platform (generated by npx cap add android)
├── ios/                                # Capacitor iOS platform (generated by npx cap add ios)
├── docs/
│   └── plans/                          # this plan lives here
├── proxy/                              # WS-Gateway push proxy (Go)
│   ├── cmd/proxy/main.go               # entry point
│   ├── internal/
│   │   ├── chatto/                     # Chatto WS client (connect, auth, event loop)
│   │   ├── fcm/                        # FCM sender (stdlib FCM v1; FCM-unified — both platforms)
│   │   ├── store/                      # per-user token/connection store (in-memory v1; SQLite follow-up)
│   │   └── api/                        # HTTP API: register device, register server+token
│   ├── Dockerfile                      # container image for deployment
│   ├── docker-compose.yml              # single-instance dev deployment
│   ├── README.md                       # deployment guide (Docker, env vars, TLS)
│   ├── go.mod
│   └── go.sum
├── scripts/
│   ├── fetch-frontend.mjs              # independent pin of Chatto frontend build
│   ├── prepare-dist.mjs                # assemble dist/ + inject mobile runtime
│   └── build-runtime.mjs               # esbuild IIFE from solander-mobile-runtime.ts
├── src/
│   ├── shell/
│   │   ├── solander-mobile-runtime.ts  # fresh mobile-native runtime (injected into SPA)
│   │   ├── server-picker.html          # first-run server URL entry
│   │   ├── settings.html               # settings UI (proxy URL, change server)
│   ├── lib/
│   │   ├── config.ts                   # server URL + proxy URL get/set via SecureStorage
│   │   ├── oauth.ts                    # @capawesome/capacitor-oauth wrapper + callback handling
│   │   ├── notifications.ts            # foreground notification bridge (realtime → local)
│   │   ├── push.ts                     # FCM token registration + foreground push handling (Firebase messaging)
│   │   └── media.ts                    # media-abstraction seam (throws unsupported in v1)
├── capacitor.config.ts                 # appId, appName, webDir, CapacitorHttp.enabled, plugins
├── package.json
├── tsconfig.json
├── vitest.config.ts
├── LICENSE                             # Apache-2.0
└── README.md
```

---

## High-Level Technical Design

> *Directional guidance for review, not implementation specification.*

### Mobile runtime injection (Phase 1)

The Chatto SPA is served from Capacitor's webview origin
(`capacitor://localhost` on iOS, `https://localhost` on Android). The runtime is
injected into the SPA's `index.html` before the first `<script>` tag (same
injection seam as Solander Desktop) and sets up:

```
┌─────────────────────────────────────────────────────────────┐
│  Chatto SPA (SvelteKit, served from capacitor://localhost)  │
│                                                             │
│  window.fetch ──patched by CapacitorHttp (native HTTP)──┐   │
│  window.fetch ──URL-rewrite layer (runtime)──────────────┤   │
│    • capacitor://localhost/api/... → https://server/api/ │   │
│    • /auth/login (relative) → https://server/auth/login  │   │
│    • https://server (external) → passthrough (CORS-free) │   │
│    • /_app/ (SPA asset) → local passthrough              │   │
│  WebSocket ──rewrite layer (runtime)─────────────────────┤   │
│    • ws://capacitor://localhost/api/realtime             │   │
│      → wss://server/api/realtime                         │   │
│  navigator.serviceWorker.register ──stub (resolve)───────┤   │
│  navigator.setAppBadge/clearAppBadge ──native badge──────┤   │
│  window.location.href (external) ──OAuth intercept───────┤   │
│  __SOLANDER_MOBILE__ global (serverUrl, runtimeReady)────┘   │
└─────────────────────────────────────────────────────────────┘
```

Key difference from desktop: `CapacitorHttp.enabled: true` means `window.fetch` is
*already* patched to use native HTTP before the runtime's URL-rewrite layer runs. The
runtime wraps the (already-native) fetch to rewrite URLs, then calls through. No
manual IPC, no signal-byte streaming.

### Push proxy data flow (Phase 2)

```
┌──────────────┐      register device      ┌──────────────────┐
│  Solander    │ ─────────────────────────► │  WS-Gateway      │
│  Mobile app  │  {fcm token,              │  (Go)            │
│              │   server URL,             │                  │
│              │   chatto bearer token}    │  per-user+server │
│              │  (stored in Keychain)     │  WS connections  │
└──────────────┘                            └────────┬─────────┘
                                                     │
                                    opens WS to each │
                                    Chatto server as │
                                    the user (bearer)│
                                                     ▼
┌──────────────┐  realtime WS events   ┌──────────────────┐
│  Chatto      │ ◄─────────────────────►│  WS-Gateway      │
│  server      │  notification_created, │  receives events │
│  (per-user   │  notification_dismissed│                  │
│   WS auth)   │                        │  forwards to:    │
└──────────────┘                        │  • FCM (Android) │
                                        │  • FCM → APNs    │
                                        │    relay (iOS)   │
                                        └────────┬─────────┘
                                                 │
                                                 ▼
                                    ┌──────────────────────┐
                                    │  FCM delivers push   │
                                    │  to device           │
                                    └──────────────────────┘
```

The proxy stores per-user registrations: `{ userID, serverURL, chattoBearerToken,
deviceToken, platform}`. On registration, it opens (or reuses) a WebSocket to the
Chatto server authenticated with the bearer token, listens for
`notification_created`/`notification_dismissed` events, builds an FCM payload
(title, body, notification_id, room_id, deep-link URL), and sends it. Token revocation
or app uninstall is handled by FCM feedback (uninstall → token invalid → proxy
removes registration on next send failure).

---

## Implementation Units

<!-- Phase 1: Mobile App (working sign-in + chat + foreground notifications) -->

### U1. Scaffold Capacitor project + independent fetch-frontend script

**Goal:** Initialize the `solander-mobile` repo as a Capacitor 7 project with the
independent frontend fetch script, placeholder config, and the basic `dist/` assembly
that serves the Chatto SPA.

**Requirements:** R1, R9

**Dependencies:** None (empty repo at `/Users/jrimmer/work/solander-mobile`)

**Files:**

- Create: `package.json` (Capacitor 7 CLI, esbuild, vitest, TypeScript)
- Create: `capacitor.config.ts` (appId `app.solander.mobile` (registered `solander.app`
  domain; reverse-DNS `app.solander.mobile`), appName `Solander`, webDir `dist`,
  `plugins.CapacitorHttp.enabled: true`)
- Create: `tsconfig.json`, `vitest.config.ts`
- Create: `scripts/fetch-frontend.mjs` (independent pin, default tag `v0.4.8`,
  structurally identical to desktop's but a separate copy)
- Create: `scripts/prepare-dist.mjs` (copy SPA to `dist/` root, `200.html` →
  `index.html` fallback, inject runtime placeholder + boot guard before first
  `<script>`, copy `server-picker.html`)
- Create: `scripts/build-runtime.mjs` (esbuild IIFE from `solander-mobile-runtime.ts`)
- Create: `src/shell/server-picker.html` (first-run server URL entry, SSRF guard
  rejecting internal/loopback addresses — port from desktop)
- Create: `src/shell/solander-mobile-runtime.ts` (empty placeholder IIFE for now)
- Create: `.gitignore` (node_modules, dist, vendor, .build, ios/, android/ build
  artifacts, `google-services.json`, `GoogleService-Info.plist`)
- Create: `LICENSE` (Apache-2.0, copied from upstream `LICENSES/Apache-2.0.txt`)
- Create: `README.md` (project description, Chatto team attribution near top, build
  instructions, platform support matrix, voice/video caveat)
- Create: `.github/workflows/ci.yml` (vitest + `pnpm prepare-dist` + `npx cap sync`
  on push/PR to main)

**Approach:**

- Initialize git repo (already done), run `npm init` + install Capacitor 7 core, CLI,
  and plugins: `@capacitor/app`, `@capacitor/local-notifications`,
  `@capacitor/browser`, `@capacitor-community/generic-oauth2`,
  `@aparajita/capacitor-secure-storage`, `@capawesome/capacitor-badge`,
  `@capacitor-firebase/messaging`. (The originally-planned `@capawesome/capacitor-oauth`
  and `@capacitor/badge` do not exist on npm; `@capacitor/push-notifications` was
  replaced by the FCM-unified `@capacitor-firebase/messaging` — see Key Decisions.)
- Add platforms: `npx cap add ios`, `npx cap add android`.
- Port `fetch-frontend.mjs` from desktop verbatim (independent copy, same default tag).
- Port `prepare-dist.mjs` structure from desktop, adapting the runtime injection to
  load `solander-mobile-runtime.js` (built from `.ts`).
- Port the SSRF guard from desktop's `server-picker.html`.
- Register the `solander://` custom scheme for deep-link callbacks in iOS
  (`Info.plist` `CFBundleURLTypes`) and Android (`AndroidManifest.xml` intent filter).

**Test scenarios:**

- Happy path: `pnpm fetch-frontend && pnpm prepare-dist` produces `dist/index.html`
  with the runtime injected before the first `<script>` and `dist/server-picker.html`
  present.
- Edge case: `prepare-dist` with no vendor build creates a fallback boot guard.
- Error path: missing `200.html` and `index.html` in vendor build exits with a clear
  error.

**Verification:**

- `pnpm prepare-dist` runs cleanly and `dist/` contains `index.html` +
  `server-picker.html`.
- `npx cap sync` succeeds on both platforms.
- `git status` shows a clean scaffold with no committed build artifacts.

---

### U2. Fresh mobile-native runtime injection layer

**Goal:** Write the `solander-mobile-runtime.ts` IIFE that makes the Chatto SPA work
under Capacitor's webview origin — the mobile equivalent of desktop's
`solander-runtime.ts`, but leveraging CapacitorHttp's global fetch patch instead of
manual IPC.

**Requirements:** R2

**Dependencies:** U1 (scaffold + build-runtime script)

**Files:**

- Create: `src/shell/solander-mobile-runtime.ts`
- Create: `src/shell/solander-mobile-runtime.spec.ts`

**Approach:**
The runtime is a single IIFE compiled to an IIFE via esbuild and injected into the
SPA's `index.html` before the first `<script>`. Sections (mirroring desktop's
architecture, adapted for Capacitor):

1. **Error guard + `__SOLANDER_MOBILE__` global**: `serverUrl` getter (reads from
   SecureStorage via async init, with a synchronous localStorage mirror populated at
   boot), `mobile: true`, `runtimeReady: false`, `runtimeError: null`.
2. **Service worker stub**: override `navigator.serviceWorker.register` to resolve
   with a fake registration (scope, update, unregister) — service workers cannot run
   under `capacitor://` / `https://localhost`.
3. **Fetch URL-rewrite layer**: wrap the *already-CapacitorHttp-patched* `window.fetch`
   to rewrite URLs:
   - `capacitor://localhost/...` and `https://localhost/...` → `https://server/...`
     (API calls the SPA derives from `window.location.origin`)
   - Relative paths (`/auth/login`, `/api/connect/...`) → `https://server/...` (would
     otherwise resolve against the webview origin)
   - External `https://` URLs → passthrough (CapacitorHttp already bypasses CORS)
   - SPA assets (`/_app/`, `/@vite/`, `/node_modules/`) → local passthrough (served by
     Capacitor's asset protocol, NOT rewritten to the server)
4. **WebSocket override**: rewrite `capacitor://localhost/api/realtime` and
   `https://localhost/api/realtime` to `wss://server/api/realtime`; passthrough other
   URLs.
5. **Badge bridge**: override `navigator.setAppBadge(count)` / `navigator.clearAppBadge()`
   to call the native badge plugin (`@capawesome/capacitor-badge`), so Chatto's own
   `isSupported()` check passes and its badge logic drives the native badge directly.
6. **Runtime-ready sentinel**: set `__SOLANDER_MOBILE__.runtimeReady = true` at the end.

Unlike desktop, there is no OAuth navigation interception or deep-link polling in this
unit — OAuth navigation interception is added in U4 via `Location.prototype`/`assign`/
`replace`/`window.open` overrides (same pattern as desktop), routing the SPA's external
`window.location.href` redirect through `@capawesome/capacitor-oauth`.

**Execution note:** Test-first. The runtime is evaluated in a mocked webview
environment (same harness pattern as desktop's `solander-runtime.spec.ts`) — mock
`window.fetch`, `WebSocket`, `navigator.serviceWorker`, `navigator.setAppBadge`, and
assert the rewrite logic for each URL category.

**Test scenarios:**

- Happy path: `capacitor://localhost/api/connect/...` fetch is rewritten to
  `https://server/api/connect/...`.
- Happy path: relative `/auth/login` fetch is rewritten to `https://server/auth/login`.
- Happy path: external `https://chatto.chattocloud.eu/...` fetch passes through.
- Edge case: `/_app/version.json` (SPA asset) is NOT rewritten — served locally.
- Edge case: WebSocket `capacitor://localhost/api/realtime` is rewritten to
  `wss://server/api/realtime`.
- Integration: `navigator.setAppBadge(5)` calls the native badge plugin.
- Integration: `navigator.serviceWorker.register()` resolves with a fake registration
  (does not reject).

**Verification:**

- All runtime spec tests pass.
- `pnpm build-runtime` produces a valid IIFE (`dist`-injected, no syntax errors).
- Manual: with a configured server URL, the SPA loads and ConnectRPC calls reach the
  server (verified via webview console logs showing 200 responses).

---

### U3. Server-URL configuration + SecureStorage + boot guard

**Goal:** First-run server-URL entry, validation, secure persistence via
`@aparajita/capacitor-secure-storage`, and runtime injection of the configured URL
before the SPA loads.

**Requirements:** R3

**Dependencies:** U1 (scaffold), U2 (runtime reads the server URL)

**Files:**

- Create: `src/lib/config.ts` (get/set/clear server URL and proxy URL via
  SecureStorage; synchronous-read mirror in localStorage for the runtime's getter)
- Modify: `src/shell/server-picker.html` (wire form submission to `config.ts`
  `setServerUrl` via Capacitor plugin import, then redirect to `/`)
- Modify: `scripts/prepare-dist.mjs` (inject boot guard that checks SecureStorage and
  routes to `server-picker.html` if no URL is configured)
- Create: `src/lib/config.spec.ts`

**Approach:**

- `config.ts` wraps `@aparajita/capacitor-secure-storage` with typed
  `getServerUrl`/`setServerUrl`/`clearServerUrl` (and `getProxyUrl`/`setProxyUrl` for
  U11, consumed by push registration and U12's settings UI).
- Because the runtime IIFE runs before any async Capacitor plugin import can resolve,
  `build-runtime.mjs` (or a sibling script) esbuild-bundles the boot guard and the
  server-picker page JS, importing `@aparajita/capacitor-secure-storage` into each —
  an inline classic `<script>` cannot `import` the plugin ES module, and
  `Capacitor.Plugins.SecureStorage` only exists after a bundled module calls
  `registerPlugin`. The boot guard (injected as a `<script>` *before* the runtime IIFE
  script) writes the stored URL to `localStorage.setItem('solander-server-url', url)`
  when present; the runtime's `serverUrl` getter then reads
  `localStorage.getItem('solander-server-url')` synchronously and MUST stay lazy (no
  init-time read — an async IIFE's `await` does not block the next script's execution,
  so the runtime always runs before any SecureStorage read resolves; a cold start with
  an empty localStorage mirror serves the picker first and reconciles from
  SecureStorage asynchronously afterwards). If SecureStorage has no URL, the boot
  guard redirects to `server-picker.html` before the runtime runs.
- The boot guard also surfaces a diagnostic state: if `__SOLANDER_MOBILE__.runtimeError`
  is set or `runtimeReady` stays `false` after the runtime script runs, it renders an
  error screen with the error message, a Retry action that re-runs the boot check, and
  a "Change server" action routing to `server-picker.html`.
- `server-picker.html` uses Capacitor's ES module imports (the webview can load ES
  modules for shell files, unlike Tauri — verify this assumption in U1; the boot-guard
  bundling above already provides the SecureStorage import path, so no runtime-injected
  `Capacitor.Plugins` global fallback is needed).
- SSRF guard (ported from desktop): reject `127.x`, `10.x`, `192.168.x`, `172.16-31.x`,
  `169.254.x`, `::1`, `localhost`, `.localhost` at entry time, since CapacitorHttp's
  scope cannot restrict to specific hostnames. The picker also enforces `https://` for
  both the server URL and the proxy URL: iOS ATS and Android API 28+ cleartext policy
  block plain `http://` loads from the native HTTP stack and the WebView, and
  token-bearing flows must not travel cleartext. A malformed or plain-`http` URL shows
  an inline field error. The submit button is disabled while `setServerUrl` persists to
  SecureStorage, and a saved-but-unreachable server resolves to the boot-guard
  diagnostic screen (Retry / Change server) instead of a dead webview.

**Test scenarios:**

- Happy path: `setServerUrl('https://chatto.chattocloud.eu')` persists to SecureStorage
  and mirrors to localStorage.
- Edge case: `getServerUrl()` returns `null` when nothing is set.
- Edge case: SSRF guard rejects `http://127.0.0.1:8080` and `https://10.0.0.1`.
- Edge case: plain-`http` public URL (e.g., `http://chatto.example.com`) is rejected
  with an inline error (https required).
- Edge case: saved-but-unreachable server → boot-guard diagnostic screen with Retry /
  Change server actions.
- Error path: SecureStorage failure (Keychain error) is caught and surfaced as an
  inline field error in `server-picker.html`.
- Integration: changing the server via the U12 settings entry calls `clearServerUrl()`
  and routes back to `server-picker.html`.

**Verification:**

- First launch with no stored URL → app shows `server-picker.html`.
- Enter a valid server URL → app redirects to the SPA and loads chat.
- `pnpm prepare-dist` boot guard correctly reads SecureStorage and routes.

---

### U4. OAuth sign-in via ASWebAuthenticationSession / Custom Tabs

**Goal:** Intercept the Chatto SPA's OAuth redirect flow and route it through
`@capawesome/capacitor-oauth`, which uses ASWebAuthenticationSession (iOS) and Chrome
Custom Tabs (Android) for a native SSO experience with automatic return to the app.

**Requirements:** R4

**Dependencies:** U2 (runtime), U3 (server URL configured)

**Files:**

- Create: `src/lib/oauth.ts` (wrap `@capawesome/capacitor-oauth` with Chatto-specific
  provider config, PKCE, and callback routing to the SPA's `/servers/callback` route)
- Modify: `src/shell/solander-mobile-runtime.ts` (add OAuth navigation interception:
  when the SPA sets `window.location.href` to an external OAuth authorize URL,
  intercept and call `oauth.ts` `startOAuthFlow` instead)
- Create: `src/lib/oauth.spec.ts`

**Approach:**

- Chatto's `startServerOAuthFlow` (in `reauth.ts`) sets `window.location.href` to the
  server's authorize URL with PKCE, saving flow state (verifier, state, remoteUrl,
  serverName) to `sessionStorage` under `chatto:oauth:flow`. The SPA's
  `/servers/callback` route reads `code` + `state` from URL params, validates state,
  and POSTs to `${flow.remoteUrl}/oauth/token`.
- The runtime intercepts the external navigation (override `Location.prototype.href`
  setter, `assign`, `replace`, `window.open` — same pattern as desktop) and calls
  `oauth.startOAuthFlow(authorizeUrl)`.
- `oauth.ts` uses `@capawesome/capacitor-oauth` to open the authorize URL in the native
  browser session (ASWebAuthenticationSession/Custom Tabs). The redirect_uri in the
  authorize URL must be rewritten to a scheme the native session can redirect to —
  `solander://callback` (registered in U1) or the `capacitor-oauth` plugin's own
  callback mechanism.
- On callback, `oauth.ts` extracts `code` + `state` and routes to the SPA's
  `/servers/callback?code=...&state=...` via `window.location.replace`, so the SPA's
  existing token-exchange code runs unchanged.
- The `redirect_uri` in the `/oauth/token` POST body must also be rewritten to match
  the authorize request. This is an explicit step in U2's fetch layer or U4's runtime
  modification: the fetch override rewrites the `redirect_uri` field inside
  `application/x-www-form-urlencoded` and JSON request bodies. Note this is NOT carried
  over from desktop — `solander-runtime.ts` rewrites only URLs and never request
  bodies — so the U4 spike must verify whether Chatto's `/oauth/token` validates
  `redirect_uri`; if it does not, the body rewrite is dead weight and can be omitted.
- On user cancel of the native session, the runtime clears the SPA's
  `chatto:oauth:flow` sessionStorage entry (verifier, state) and leaves the pre-flow
  location intact — otherwise stale flow state breaks the next attempt with a state
  mismatch on `/servers/callback`.
- Add a return-failure path: if no callback arrives within a timeout (`appUrlOpen`/
  `appStateChange` never fires), surface a "Sign-in interrupted" state back in the SPA
  and clear the flow state.

**Execution note:** The exact `@capawesome/capacitor-oauth` provider config (custom
provider vs. generic OIDC, whether Chatto's server-mediated OAuth accepts a non-web
`redirect_uri`) is an open question deferred to a spike against a real Chatto server.
The unit implements the interception + routing; the provider config is validated
empirically. **Contingency:** if `@capawesome/capacitor-oauth` cannot be configured
for Chatto's server-mediated OAuth (the Chatto server is itself the OAuth client,
which may constrain `redirect_uri`), fall back to the desktop's proven system-browser

- `solander://callback` deep-link approach (already working in Solander Desktop
production). The deep-link scheme and `Info.plist`/`AndroidManifest.xml` registration
from U1 support this fallback without rework — only the `oauth.ts` implementation
changes from the plugin to `@capacitor/browser` + `@capacitor/app` `appUrlOpen` listener.

**Test scenarios:**

- Happy path: SPA sets `window.location.href` to an external authorize URL → runtime
  intercepts and calls `oauth.startOAuthFlow`.
- Happy path: OAuth callback with valid `code` + `state` → routes to
  `/servers/callback?code=...&state=...`.
- Edge case: OAuth callback with `error` param → routes to `/servers/callback` with
  error params.
- Error path: OAuth flow cancelled by user → runtime clears `chatto:oauth:flow` and
  restores the SPA to its pre-flow state.

**Verification:**

- Manual: against a real Chatto server, tapping "Add Server" → entering URL → sign-in
  opens the native browser session, completes OAuth, and returns to the app with the
  SPA logged in.

---

### U5. Working chat end-to-end (ConnectRPC + realtime WS)

**Goal:** Validate that the runtime layer (U2) + server config (U3) + OAuth (U4) result
in a fully working chat experience: sign-in, channel list, message sending, realtime
message receipt.

**Requirements:** R5

**Dependencies:** U2, U3, U4

**Files:**

- No new files — this is a validation/integration unit.
- Modify: `src/shell/solander-mobile-runtime.ts` (fix any issues surfaced during
  end-to-end testing — e.g., additional URL categories, WebSocket subprotocol
  handling, ConnectRPC binary format quirks).

**Approach:**

- Run `pnpm fetch-frontend && pnpm prepare-dist && npx cap sync` and launch on an iOS
  simulator / device and Android emulator / device.
- Walk through: first-run server entry → OAuth sign-in → channel list renders → send a
  message → receive a realtime message → switch channels.
- Monitor webview console (Safari Web Inspector for iOS, `chrome://inspect` for
  Android) for fetch/WebSocket errors and patch the runtime as needed.
- Known risk areas from desktop experience: relative-path fetch rewrite (login's
  `/auth/login`), ConnectRPC binary response parsing (validated by the U1/U2 spike — if
  CapacitorHttp mangles binary bodies, the runtime fetch wrapper re-routes
  `application/proto` through `CapacitorHttp.request()` with base64 +
  `responseType: arraybuffer`), WebSocket subprotocol negotiation, SPA asset routing
  (`/_app/version.json`).

**Execution note:** This is a debugging/validation unit, not a code-writing unit. Time
budget 2-4 hours; if issues are found, they manifest as runtime fixes to U2's runtime.

**Test scenarios:**

- Integration: sign-in completes and the SPA shows the authenticated channel list.
- Integration: sending a message in a channel succeeds (ConnectRPC `SendMessage`).
- Integration: receiving a realtime message updates the channel (WS event).

**Verification:**

- User confirms end-to-end sign-in + chat works against a real Chatto server on both
  iOS and Android (iOS first per user's testing preference).

---

### U6. Foreground local notifications + app badge

**Goal:** Bridge Chatto's realtime notification events to native local notifications
and the app badge, compensating for the dead service-worker-based notification path.

**Requirements:** R6

**Dependencies:** U2 (runtime + badge bridge), U5 (chat working to produce
notification events), U10 (frame-format spike — if the spike is deferred to Phase 2,
the notification bridge re-sequences after it)

**Files:**

- Create: `src/lib/notifications.ts` (foreground notification bridge: listen for
  Chatto realtime `notification_created` events via the SPA's existing event system,
  call `@capacitor/local-notifications` to display; listen for
  `notification_dismissed` to cancel)
- Modify: `src/shell/solander-mobile-runtime.ts` (wire the notification bridge into
  the runtime init, alongside the badge bridge)
- Create: `src/lib/notifications.spec.ts`

**Approach:**

- Chatto's SPA receives `notification_created` events on its realtime WebSocket (the
  same socket the runtime rewrote in U2). The SPA's notification store updates, and
  on the web it would call `self.registration.showNotification` (dead under
  Capacitor).
- `notifications.ts` intercepts the realtime event stream: the U2 WebSocket override
  wraps constructed `WebSocket` instances and decodes incoming notification frames (the
  same length-prefixed protobuf frame format U10 reverse-engineers in Phase 2 — the
  frame-format spike is added as a U6 dependency; if it is deferred to Phase 2, this
  unit re-sequences after it). It cannot import the SPA's Svelte stores — the runtime
  is injected before the SPA loads. On `notification_created` it calls
  `LocalNotifications.schedule({ notifications: [{ title, body, id, ... }] })`; on
  `notification_dismissed` it cancels.
- The badge is already handled by the runtime's `navigator.setAppBadge`/`clearAppBadge`
  override (U2), which Chatto's `NotificationSync.svelte` component drives directly.
- Notification tap should deep-link to the relevant channel (set
  `extra: { roomId, eventId }` and handle the tap via
  `LocalNotifications.addListener('localNotificationActionPerformed', ...)` routing
  to the SPA's channel route).
- Request notification permission on first sign-in via
  `LocalNotifications.requestPermissions()`.
- Key local-notification scheduling by `notification_id` with a dedupe window so the
  same event delivered via realtime WS (this unit) and via `pushNotificationReceived`
  (U11) shows once. While the realtime WS is live, foreground pushes from the proxy are
  ignored — the WS is the authoritative foreground source.
- Route both tap listeners (`localNotificationActionPerformed` and
  `pushNotificationActionPerformed`) into one pending-deep-link buffer, consumed after
  SPA auth is ready; a tap while the app is killed queues the target until the boot
  guard + runtime + SPA auth complete.

**Test scenarios:**

- Happy path: realtime `notification_created` event → local notification displayed.
- Happy path: `notification_dismissed` event → local notification cancelled.
- Happy path: `navigator.setAppBadge(3)` → app badge shows 3.
- Edge case: notification permission denied → badge still works, notifications silent.
- Integration: tapping a notification navigates to the correct channel.

**Verification:**

- With the app in the foreground, receiving a message in a muted channel triggers a
  local notification.
- The app badge reflects the unread count.
- Manual: send a message from another client, observe the notification on the mobile
  app.

---

### U7. Voice/media abstraction seam (v1 throws unsupported)

**Goal:** Leave a media-abstraction seam that throws "unsupported" in v1, with the
CSP and entitlement allowances for future WebRTC, but no LiveKit integration.

**Requirements:** (implicit from Scope Boundaries — voice/video deferred)

**Dependencies:** U1 (CSP config), U2 (runtime)

**Files:**

- Create: `src/lib/media.ts` (`getPlatformCapability`, `getMic`, `getCamera`,
  `getScreen`, `joinRoom` — all return/throw unsupported, mirroring desktop's U8)
- Modify: `capacitor.config.ts` (CSP `media-src 'self' blob: mediastream:` only — iOS
  entitlements and Android `CAMERA`/`RECORD_AUDIO` permissions are deferred to the
  LiveKit follow-up, since unused permission declarations invite App Store/Play review
  friction in v1)
- Create: `src/lib/media.spec.ts`

**Approach:**

- Port desktop's `media.ts` (`getPlatformCapability` returns `'unsupported'` on all
  platforms in v1; `getMic`/`getCamera`/`getScreen`/`joinRoom` throw).
- Keep the `media.ts` seam and the CSP `media-src` allowance in v1; defer the iOS
  `Info.plist` usage descriptions and Android manifest permissions to the LiveKit
  follow-up plan, since no v1 code path exercises them and unused permission
  declarations work against the plan's store-review strategy.
- Add CSP `media-src` allowing `blob:` and `mediastream:` for future WebRTC streams.
- `getPlatformCapability` can detect platform via `Capacitor.getPlatform()` and return
  `'unsupported'` uniformly in v1 (mobile WebRTC is viable but not implemented).

**Test scenarios:**

- Happy path: `getPlatformCapability()` returns `'unsupported'` on iOS and Android.
- Error path: `getMic()` throws an unsupported error.

**Verification:**

- `media.spec.ts` passes (mock `Capacitor.getPlatform` to `'ios'` and `'android'`).
- CSP `media-src` allowance is present in the config; entitlements/permissions deferred
  per plan.

---

### U8. CI workflow + release scaffolding

**Goal:** CI that runs tests and validates the build on every push, plus release
scaffolding (README, LICENSE, placeholder icon, GitHub issue for signing).

**Requirements:** R9

**Dependencies:** U1 (scaffold), U2-U7 (tests to run in CI)

**Files:**

- Create: `.github/workflows/ci.yml` (vitest on Linux, `pnpm prepare-dist`, `npx cap
  sync ios` + `npx cap sync android` — no native build in CI v1, just sync validation)
- Create: `.github/workflows/release.yml` (per-platform build, triggered on `v*` tags,
  draft GitHub releases — structurally similar to desktop's, adapted for Capacitor's
  `npx cap build` commands; unsigned dev builds first)
- Create: `src/shell/icon-source.png` + generated icons (placeholder, NOT using Chatto
  marks — same blue-gradient placeholder as desktop)
- Create: GitHub issue for app icon replacement (noting the Chatto NOTICE trademark
  restriction)
- Create: GitHub issue for store signing (Apple Developer Program + Google Play
  Console)

**Approach:**

- Port desktop's `ci.yml` and `release.yml` structure, adapting the build commands to
  Capacitor (`npx cap build ios`, `npx cap build android`).
- Generate placeholder icons via a 1024x1024 source PNG (same blue gradient as
  desktop, since it's not a Chatto mark).
- CI must mock `navigator.platform` / `Capacitor.getPlatform` in tests that depend on
  platform (lesson from desktop's `media.spec.ts` CI failure).

**Test scenarios:**

- Integration: CI passes on push to main (vitest + prepare-dist + cap sync).

**Verification:**

- `ci.yml` runs green on main.
- README and LICENSE are present with Chatto team attribution.

---

<!-- Phase 2: WS-Gateway Push Proxy + App-Side Push -->

### U9. WS-Gateway push proxy scaffolding (Go)

**Goal:** Scaffold the Go push proxy with the HTTP registration API, per-user token
store, and the basic structure for Chatto WebSocket clients.

**Requirements:** R7

**Dependencies:** None (proxy is independent of the app; can be developed in parallel
with U1-U8 but is sequenced after the app works per the user's "apps working first"
preference)

**Files:**

- Create: `proxy/go.mod` (module `github.com/jrimmer/solander-mobile/proxy`)
- Create: `proxy/cmd/proxy/main.go` (HTTP server entry point, config from env)
- Create: `proxy/internal/api/handler.go` (HTTP API: `POST /register` accepts
  `{userID, serverURL, chattoBearerToken, deviceToken, platform}`; `POST /unregister`
  removes a device)
- Create: `proxy/internal/store/store.go` (in-memory v1: map of userID → []Registration;
  SQLite follow-up for persistence)
- Create: `proxy/internal/store/types.go` (`Registration` struct)
- Create: `proxy/Dockerfile` (for future deployment)

**Approach:**

- HTTP API with `POST /register` and `POST /unregister` endpoints. Registration
  triggers opening (or reusing) a WebSocket to the Chatto server.
- **Proxy-side `serverURL` validation (SSRF guard):** require an `https` scheme, reject
  loopback/private/link-local literals, and re-validate the host after DNS resolution
  (rebinding guard) before every WS dial. The app-side picker guard is entry-time and
  trivially bypassed by calling the API directly.
- **Registration authz:** replace the shared `PROXY_API_KEY` with per-user proxy
  credentials where feasible (a short-lived token minted by the Chatto server, or a
  device-attested registration). If the shared key is retained for v1, document that it
  is extractable from the distributed app (i.e., effectively public), add rate limiting
  on `/register`, and require per-device authorization on `/unregister` (a caller may
  only unregister its own `deviceToken`).
- **Store scope:** the v1 store holds one registration per (user, device); when the
  app's active server changes, it unregisters the previous server's registration before
  registering the new one (cross-server aggregation is deferred).
- In-memory store for v1 (no persistence — registrations are lost on proxy restart,
  which is acceptable for dev; the app re-registers on launch).
- Config via env vars: `PORT` (default 8080), `PROXY_API_KEY`, and
  `FCM_CREDENTIALS_PATH` (path to the Firebase service-account JSON). FCM-unified:
  there are NO APNs env vars — the proxy never talks to APNs (iOS delivers via
  FCM's APNs relay; the `.p8` lives in the Firebase console).
- Basic auth or shared secret for the registration API (env var `PROXY_API_KEY`); the
  app sends this key in the `Authorization` header.

**Test scenarios:**

- Happy path: `POST /register` with valid payload returns 200 and opens a WS
  connection (mocked in tests).
- Happy path: `POST /unregister` removes the registration and closes the WS.
- Edge case: duplicate registration (same deviceToken) updates rather than duplicates.
- Error path: invalid payload returns 400.

**Verification:**

- `go test ./proxy/...` passes.
- Proxy starts and serves the registration API on localhost.

---

### U10. Chatto WebSocket client + event forwarding (Go)

**Goal:** Implement the Go WebSocket client that connects to a Chatto server as a user
(bearer token), receives realtime events, and forwards `notification_created` /
`notification_dismissed` to the FCM sender.

**Requirements:** R7

**Dependencies:** U9 (proxy scaffolding + store)

**Files:**

- Create: `proxy/internal/chatto/client.go` (WebSocket client: connect, send
  `RealtimeClientHello` with bearer token, receive protobuf frames, decode
  notification events)
- Create: `proxy/internal/chatto/proto.go` (HAND-ROLLED protobuf wire code —
  `protoc`/`buf` and `protoc-gen-go` were unavailable offline; the realtime frame
  format was verified live against a Chatto 0.4.8 server)
- Create: `proxy/internal/chatto/events.go` (event type constants and dispatch)
- Create: `proxy/internal/fcm/sender.go` (stdlib FCM v1 HTTP sender — JWT RS256
  service-account auth + `messages:send`; the Firebase Admin SDK is unavailable
  offline and the stdlib implementation removes that dependency)
- Create: `proxy/internal/chatto/client_test.go`

**Execution notes (actual implementation):**

- The plan originally named protoc-generated bindings (`buf`/`protoc`) and the
  Firebase Admin SDK + `sideshow/apns2`; those were unavailable in the offline build
  environment, so the implementation hand-rolls the protobuf wire code in
  `proxy/internal/chatto/proto.go` and implements FCM v1 directly with the Go stdlib.
- **FCM-unified (Path B, user decision):** the APNs sender (`apns/sender.go`) is
  DELETED — the proxy talks to FCM only, for both platforms (iOS via FCM's APNs
  relay). No `APNS_*` env vars.
- The realtime WS frame format was verified against a LIVE Chatto 0.4.8 server: each
  WS message is ONE bare binary protobuf frame (`RealtimeClientFrame`/`RealtimeServerFrame`
  `.toBinary()`), NOT length-prefixed; `eventBus.svelte.ts` is the authoritative client
  module. The proxy sends `hello` then `subscribe_events` and decodes the projection
  stream (`notifications_replace` operations with `change.action` CREATED/DISMISSED +
  `silent`), with identity binding (`viewer_upsert`) enforced on every projection event.

**Approach:**

- Generate Go protobuf bindings from the Chatto proto files (vendored or via `buf`).
- `chatto.Client` opens a WebSocket to `${serverURL}/api/realtime`, sends the
  `RealtimeClientHello` frame with the bearer token, then sends the `subscribe_events`
  handshake. Notifications arrive via the projection stream: decode
  `RealtimeProjectionEvent` → `notifications_replace` operations and translate
  `change.action` CREATED/DISMISSED (+ the `silent` flag) into push events. (The
  transient `notification_created`/`notification_dismissed` frames are reserved
  upstream and are NOT emitted by current servers — pin a minimum Chatto server version
  for proxy compatibility.)
- On a CREATED notification (with `silent: false`), build a push payload:
  `{notification: {title, body}, data: {notificationID, roomID, eventID}, badge via
  appBadge}` and send to FCM for the user's registrations. FCM delivers the
  notification-message to the tray on both platforms (Android natively; iOS via the
  APNs relay), and the app renders it locally in the foreground (U6 bridge, deduped).
  `appBadge` is derived from the projection's per-server unread counts
  (`room_counts`), and the baseline is re-synced after every (re)connect — the proxy
  only sees live events from the moment its WS connects.
- On a DISMISSED operation, send a dismiss payload (FCM `data` with
  `action: dismiss`) so the app can cancel the local notification.
- Reconnect on WebSocket close with exponential backoff (cap 60s) for transient
  disconnects. Distinguish WS auth failures (`RealtimeError`/`RealtimeClose`, 401, or
  authentication close codes) from network close: on auth failure, stop reconnecting
  and drop the registration — retrying with a dead bearer token silently kills push
  until the user reopens the app.
- FCM sender: FCM v1 `messages:send`, one token per request (v1 device counts are
  far below the 500/multicast ceiling; batching is a follow-up if needed).

**Execution note (superseded by the live gate):** the original plan described a
Phase 2 entry gate verifying (a) a second per-user WS is accepted, (b) the SPA bearer
token authenticates the realtime handshake, and (c) connections survive idle periods.
This gate PASSED against a live Chatto 0.4.8 server (see the U10 commit history); the
frame format assumption it referenced ("length-prefixed header + protobuf body") was
wrong — the authoritative client module is `lib/state/server/eventBus.svelte.ts` and
frames are bare protobuf.

**Test scenarios:**

- Happy path: notification event → FCM sender called with the correct payload.
- Happy path: `notification_dismissed` event → dismiss payload sent.
- Edge case: `silent: true` notification → not forwarded (respects DND/silent).
- Error path: WS disconnect → reconnect with backoff.
- Error path: FCM send failure (invalid token) → registration removed.

**Verification:**

- `go test ./proxy/internal/chatto/...` passes.
- Manual: with the proxy running and a registration, trigger a notification on the
  Chatto server → observe the push arriving at the device (requires U11 app-side
  registration first).

---

### U11. App-side push registration + foreground push handling

**Goal:** The app obtains an FCM device token (both platforms — FCM-unified),
registers it with the WS-Gateway proxy alongside the user's Chatto bearer token and
server URL (all via SecureStorage), and handles foreground push deliveries.

**Requirements:** R8, R3 (proxy URL config)

**Dependencies:** U3 (SecureStorage config), U6 (notification handling), U9 (proxy API),
U10 (proxy forwards events)

**Files:**

- Create: `src/lib/push.ts` (`registerForPush`: request permission, get the FCM
  token via `@capacitor-firebase/messaging`, POST to proxy `/register`;
  `unregisterForPush`: POST to proxy `/unregister` on sign-out)
- Modify: `src/lib/config.ts` (add `getProxyUrl`/`setProxyUrl` via SecureStorage;
  default to a well-known proxy endpoint, configurable in settings)
- Modify: `src/shell/solander-mobile-runtime.ts` (call `registerForPush` after
  successful sign-in; listen for `pushNotificationReceived` in the foreground and
  route to the local-notifications bridge from U6)
- Create: `src/lib/push.spec.ts`

**Approach:**

- `@capacitor-firebase/messaging` registers FCM tokens on BOTH platforms (FCM-unified;
  on iOS the Firebase SDK exchanges the APNs token for an FCM token — the
  `AppDelegate.swift` forwarding methods are already wired). Requires
  `google-services.json` (Android) and `GoogleService-Info.plist` (iOS) — Firebase
  project setup is a documented prerequisite.
- On sign-in success (detected via the SPA's auth state or the OAuth callback in U4),
  call `Messaging.requestPermissions()` → `Messaging.getToken()` (returns the FCM
  token directly) → POST to proxy `/register` with
  `{userID, serverURL, chattoBearerToken, deviceToken, platform: "fcm"}`.
- The `chattoBearerToken` comes from SecureStorage, populated by the token-capture
  seam added in U4: the runtime's fetch override intercepts the SPA's `/oauth/token`
  POST (or the realtime WS handshake frame) and persists the access token to
  SecureStorage (via `config.setBearerToken`/`getBearerToken`). This replaces the
  "readable from the SPA's server connection manager" alternative, which is not
  reachable from an injected IIFE.
- Re-register on token rotation: whenever the SPA refreshes its bearer token (captured
  by the U4 fetch-override seam) or the app returns to the foreground, re-POST
  `/register` with the current token so the proxy's stored credential never goes stale
  (see U10 auth-failure handling).
- Treat the plugin's `tokenReceived` event as a device-token-refresh signal:
  re-POST `/register` whenever a new FCM token arrives (app reinstall, data
  clear, Play services update), not only at initial sign-in — otherwise the proxy's
  invalid-token cleanup deletes the registration with nothing to re-register it.
- Listen for `notificationReceived` (foreground) → route to U6's local
  notification bridge (so foreground pushes look the same as realtime-derived
  notifications); while the realtime WS is live, foreground pushes are ignored (U6
  dedupe rule). FCM notification-messages auto-display in the tray when the app is
  backgrounded/killed on both platforms. Tap handling routes through the shared
  pending-deep-link buffer defined in U6.
- Listen for `notificationActionPerformed` (background/tap) → deep-link to the
  channel.
- On sign-out (detected by watching the SPA's auth state via the runtime bridge), POST
  to proxy `/unregister` to stop push for that user+device, then wipe the SecureStorage
  bearer token and server URL and let the boot guard route back to `server-picker.html`.
  `/unregister` failure is logged and retried without blocking sign-out.

**Execution note:** Firebase project creation and `google-services.json` /
`GoogleService-Info.plist` plumbing is a prerequisite that must be documented but
can use a dev Firebase project for v1. The APNs `.p8` auth key is generated in the
Apple Developer portal and uploaded to the FIREBASE CONSOLE (Cloud Messaging → iOS
app) — it never reaches the proxy (FCM-unified). iOS push validation waits for
signing setup; Android (FCM) can be validated first with a dev Firebase project.

**Test scenarios:**

- Happy path: `registerForPush` obtains a device token and POSTs to the proxy.
- Happy path: foreground push received → local notification displayed.
- Happy path: background push tap → deep-links to the channel.
- Edge case: push permission denied → no registration, no error.
- Error path: proxy `/register` fails → retry with backoff, surface non-blocking
  error.
- Integration: sign-out → `/unregister` called.

**Verification:**

- On Android (FCM): background the app, trigger a notification on the Chatto server,
  observe a native push notification arrive.
- On iOS (APNs): same, once Apple Developer signing is configured (may be deferred
  to the signing follow-up; Android-first validation is acceptable).

---

### U12. Proxy deployment docs + app settings UI for proxy URL

**Goal:** Document proxy deployment (Docker, env vars, TLS termination) and add a
settings UI in the app for configuring the push proxy URL (defaulting to a well-known
endpoint).

**Requirements:** R8, R9

**Dependencies:** U9 (proxy), U11 (app-side registration)

**Files:**

- Create: `proxy/README.md` (deployment guide: Docker, env vars, FCM credentials,
  Firebase setup, TLS via reverse proxy)
- Create: `proxy/docker-compose.yml` (single-instance dev deployment)
- Create: `src/shell/settings.html` (settings UI: proxy URL field + change-server
  entry, persisted via `config.setProxyUrl` / `config.clearServerUrl`)

**Approach:**

- `proxy/README.md` covers: building the Go binary, Docker deployment, env var
  reference, Firebase service account JSON placement, TLS via Caddy/nginx reverse
  proxy, and the registration API contract. FCM-unified: the only credential is the
  Firebase service account; the APNs `.p8` is uploaded in the Firebase console, not
  the proxy.
- A native settings route is registered as `solander://settings` (surfaced from the
  SPA) and renders `src/shell/settings.html`, letting the user configure the proxy URL
  and change the server. The proxy URL defaults to a user-configured value (a vendor
  "well-known endpoint" is only a placeholder — its operator and guarantees must be
  documented before it ships as the default, per the trust-boundary decision) and the
  proxy URL field requires `https://`. The change-server entry calls
  `config.clearServerUrl()` and routes to `server-picker.html`, fixing the otherwise
  permanent first-run lock-in.

**Test scenarios:**

- Happy path: setting a proxy URL persists to SecureStorage and is used by
  `registerForPush`.
- Integration: changing the server via settings clears the server URL and re-runs the
  boot-guard picker.

**Verification:**

- `proxy/README.md` is comprehensive.
- Proxy URL is configurable in the app and persists across launches.

---

## System-Wide Impact

- **Interaction graph:** The runtime injection layer sits between the Chatto SPA and
  Capacitor's native bridges (CapacitorHttp for fetch, native WebSocket, badge plugin,
  local-notifications plugin, push-notifications plugin, OAuth plugin). The WS-Gateway
  proxy sits between the Chatto server's realtime WS and the FCM/APNs push services.
- **Error propagation:** Runtime errors set `__SOLANDER_MOBILE__.runtimeError` and
  leave `runtimeReady: false`, allowing the boot guard to show a diagnostic state
  (error message, Retry, Change server — see U3).
  Proxy errors (WS disconnect, FCM/APNs send failure) are logged and retried with
  backoff; failed sends remove invalid device tokens.
- **State lifecycle risks:** SecureStorage is the single source of truth for server URL,
  proxy URL, and bearer tokens; the runtime's localStorage mirror is a read cache
  populated by the boot guard. If SecureStorage and localStorage diverge (e.g., app
  data partially cleared), the boot guard reconciles (SecureStorage wins). The proxy's
  in-memory registration store is lost on restart; the app re-registers on launch.
- **API surface parity:** The mobile runtime must handle the same URL categories as
  desktop (tauri/capacitor-origin rewrite, relative-path prepend, external passthrough,
  SPA-asset exclusion) — verified by porting desktop's test scenarios.
- **Integration coverage:** End-to-end sign-in + chat (U5) and end-to-end push (U10 +
  U11) are cross-layer scenarios that unit tests alone cannot prove; they require
  manual validation against a real Chatto server.
- **Unchanged invariants:** The Chatto SPA's source is never modified — all adaptation
  is in the runtime injection layer and the boot guard. The upstream OAuth flow,
  ConnectRPC transport, and realtime WS protocol run unchanged; only the transport
  URLs are rewritten.

---

## Risks & Dependencies

| Risk | Mitigation |
|------|------------|
| `@capawesome/capacitor-oauth` provider config doesn't match Chatto's server-mediated OAuth (server is the OAuth client, redirect_uri constraints) | U4 includes an empirical spike against a real server; if the plugin can't be configured, fall back to the desktop's system-browser + deep-link approach (already proven on desktop) |
| CapacitorHttp global fetch patch doesn't handle all ConnectRPC cases (binary protobuf, streaming) | U1/U2 includes a binary `application/proto` round-trip spike on both platforms; if CapacitorHttp mangles binary bodies or buffers streams, the runtime fetch wrapper re-routes `application/proto` requests through `CapacitorHttp.request()` with base64 data + `responseType: arraybuffer`, and U2/U5 are re-costed (the "substantially simpler than desktop" claim is dropped) |
| iOS WKWebView suspends JS in background, killing the realtime WS — foreground notifications work but background requires the proxy | This is the expected architecture (U6 = foreground, U9-U11 = background via proxy); no mitigation needed beyond documenting the limitation |
| Chatto realtime WS frame format (header + protobuf) must be reverse-engineered for the Go proxy client | The frontend's WS client code (`lib/state/server/eventBus.svelte.ts`) is the reference; proto definitions are in the upstream repo. Phase 2 entry gate in U10 validates the handshake and connection model against a real server. |
| Firebase project + APNs auth key setup is a prerequisite for push (U11) that depends on external account creation | Documented as a prerequisite; Android (FCM) can be validated first with a dev Firebase project; iOS push validation may slip to the signing follow-up |
| Apple App Store may reject a bare WebView wrapper with insufficient native value | The push proxy + native notifications + badge + OAuth (ASWebAuthenticationSession) constitute genuine native value; the README and store listing must emphasize these, not "it wraps a website" |
| Push proxy scaling (one WS per user+server) is unbounded for v1 | Accepted for v1 (single-instance, dev deployment); horizontal scaling and connection pooling are deferred. Document the scaling ceiling. |
| `@aparajita/capacitor-secure-storage` API differences across iOS/Android (Keychain vs EncryptedSharedPreferences) | Test on both platforms in U3; the plugin abstracts the differences but edge cases (keychain access group, biometric prompt) may surface |

---

## Phased Delivery

### Phase 1 — Working App (U1-U8)

Ships a mobile app with sign-in, chat, foreground notifications, and badge, validated
against a real Chatto server. No background push. This is the "apps working first"
milestone the user requested.

**Store submission is gated on Phase 2 completion** — Phase 1 exits in the
bare-wrapper shape the App Store review risk table flags, so it is distributed via
sideload/TestFlight only. External account work (Apple Developer Program, Google Play
Console, Firebase project) starts in parallel with U1-U8 so the Phase 2 push feature
is not blocked by non-technical prerequisites.

- **U1** Scaffold + fetch-frontend
- **U2** Mobile-native runtime
- **U3** Server config + SecureStorage + boot guard
- **U4** OAuth sign-in
- **U5** Working chat (validation)
- **U6** Foreground notifications + badge
- **U7** Media seam (throws unsupported)
- **U8** CI + release scaffolding

### Phase 2 — Background Push (U9-U12)

Adds the WS-Gateway push proxy and app-side push registration so users receive native
push notifications when the app is backgrounded or killed.

- **U9** Proxy scaffolding
- **U10** Chatto WS client + event forwarding
- **U11** App-side push registration + foreground push handling
- **U12** Proxy deployment docs + settings UI

---

## Documentation / Operational Notes

- **README.md** must credit the Chatto team prominently near the top (user requirement),
  describe the project as a thin mobile wrapper around the excellent Chatto frontend,
  and include build instructions, platform support matrix, voice/video caveat, and push
  proxy architecture overview.
- **proxy/README.md** covers deployment, env vars, FCM/APNs credential setup, and the
  registration API contract.
- **CI** (`ci.yml`) runs vitest + `prepare-dist` + `npx cap sync` on every push/PR.
  Native builds (`npx cap build`) are in `release.yml` triggered on `v*` tags.
- **Unsigned dev builds first**: v1 release builds are unsigned/ad-hoc; users sideload.
  Store signing (Apple Developer Program, Google Play Console) is a documented
  follow-up with a GitHub issue.
- **Push proxy deployment**: v1 runs as a single-instance Docker container; production
  scaling is deferred. The proxy URL is configurable in the app settings.

---

## Sources & References

- **Origin context:** This plan continues the Solander Desktop work at
  `/Users/jrimmer/work/chatto-desktop` (Tauri wrapper for Chatto). The mobile app
  follows the same standalone-wrapper rationale and reuses architectural patterns from
  the desktop runtime.
- Related code: `chatto-desktop/src/shell/solander-runtime.ts` (architectural blueprint),
  `chatto-desktop/scripts/fetch-frontend.mjs`, `chatto-desktop/scripts/prepare-dist.mjs`
- Related upstream: `chattocorp/chatto` (Apache-2.0 frontend, AGPL-3.0 server),
  `proto/chatto/realtime/v1/realtime.proto`, `proto/chatto/api/v1/push_notifications.proto`
- External docs:
  - [Capacitor HTTP plugin](https://capacitorjs.com/docs/apis/http)
  - [@capawesome/capacitor-oauth](https://capawesome.io/docs/plugins/oauth/)
  - [@aparajita/capacitor-secure-storage](https://www.npmjs.com/package/@aparajita/capacitor-secure-storage)
  - [@capacitor/app lifecycle](https://capacitorjs.com/docs/apis/app)
  - [@capacitor/local-notifications](https://capacitorjs.com/docs/apis/local-notifications)
  - [Firebase Admin Go SDK](https://firebase.google.com/docs/cloud-messaging/send/admin-sdk)
  - [sideshow/apns2](https://github.com/sideshow/apns2)
