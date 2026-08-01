# Solander Mobile

Solander Mobile is a thin, standalone mobile wrapper around the excellent
**[Chatto](https://github.com/chattocorp/chatto)** web frontend, built with
[Capacitor 7](https://capacitorjs.com). It runs the pinned Chatto SPA in a
native WebView on **iOS and Android** and adapts the SPA to the Capacitor
webview origin with a runtime injection layer, plus a companion **WS-Gateway
push proxy** (Go) that delivers background push via **FCM only** — Android
natively, iOS via FCM's APNs relay (FCM-unified, one sender).

> **Attribution:** Solander Mobile wraps the Chatto frontend, which is
> Apache-2.0 licensed by the Chatto team. This project is an independent
> wrapper, not affiliated with Chatto. Chatto trademarks and marks are not
> used. See `LICENSE` (Apache-2.0, matching the frontend's license).

## Why a native app (vs. mobile web / PWA)

The baseline this wrapper must beat is installing the Chatto SPA in a mobile
browser, where service workers and the Web Push API already work and the server
already supports Web Push/VAPID. The native app earns its keep on the beats the
browser baseline cannot deliver:

- **Push without a VAPID-configured server** — via the WS-Gateway proxy
- **Native app-icon badge**
- **Native OAuth sessions** (ASWebAuthenticationSession / Chrome Custom Tabs)
- **Background reliability** — iOS suspends the browser tab, but the app can
  still receive push
- **Store presence**

## Platform support

| Platform | Status |
|----------|--------|
| iOS | Phase 1 (working app); push after signing setup |
| Android | Phase 1 (working app); push via FCM |
| Desktop | Out of scope — see [Solander Desktop](https://github.com/jrimmer/chatto-desktop) (Tauri) |

**Voice/video:** explicitly out of scope for v1. LiveKit WebRTC is viable on
mobile WebViews (unlike desktop Linux WebKitGTK) but is deferred to a follow-up
plan; a media-abstraction seam (`src/lib/media.ts`) throws `unsupported` in v1.

## Architecture

```
┌──────────────────────┐    CapacitorWebView    ┌──────────────────────┐
│  Chatto SPA          │ ◄────────────────────► │  Solander Mobile app │
│  (SvelteKit, pinned) │   runtime injection    │  (Capacitor 7)       │
└──────────────────────┘   (fetch/WS rewrite,   └──────────────────────┘
                           SW stub, badge,            │
                           OAuth intercept)           │ push registration
                                                      ▼
                           ┌────────────────────────────────────┐
                           │  WS-Gateway push proxy (Go)        │
                           │  per-user WS → FCM                 │
                           │  (Android native / iOS via APNs    │
                           │   relay; .p8 in Firebase console)  │
                           └────────────────────────────────────┘
```

Key pieces:

- `src/shell/solander-mobile-runtime.ts` — the injected runtime: rewrites
  `capacitor://localhost` / `https://localhost` API calls and relative paths to
  the configured Chatto server, overrides WebSocket for realtime, stubs service
  workers (dead under Capacitor's custom scheme), bridges the badge API, and
  intercepts OAuth navigation.
- `src/shell/boot-guard.ts` — first-run guard: checks SecureStorage for the
  server URL, mirrors it into localStorage, routes to `server-picker.html` when
  unset, and shows a diagnostic screen on runtime failure.
- `proxy/` — the Go WS-Gateway push proxy (see `proxy/README.md`).

## Build

Prerequisites: Node.js ≥ 20, pnpm, and for device builds the Capacitor
platform toolchains (Xcode for iOS, Android SDK for Android).

```bash
pnpm install
pnpm fetch-frontend      # clone + build the pinned Chatto SPA (needs network)
pnpm prepare-dist        # build runtime + boot guard, assemble dist/
pnpm test                # vitest
npx cap sync ios         # generate/update the iOS platform
npx cap sync android     # generate/update the Android platform
```

Offline note: with no network, `pnpm fetch-frontend` cannot clone upstream.
Set `SOLANDER_FRONTEND_SOURCE` to a directory containing a pre-built Chatto
SPA to copy it instead.

## Push proxy

Background push requires the WS-Gateway proxy: Chatto's server only supports
Web Push/VAPID, not FCM/APNs, and iOS cannot keep a WebSocket alive in the
background. See `proxy/README.md` for deployment (Docker, env vars, TLS,
Firebase setup) and the registration API contract. The proxy URL is
configurable in the app's settings screen (`solander://settings`).

### Firebase (push prerequisites)

One Firebase project serves both platforms — the app registers **FCM tokens**
on Android and iOS; the proxy sends to FCM only, and FCM relays to APNs on
iOS using the APNs `.p8` key uploaded in the Firebase console.

1. Create a Firebase project (Spark free tier is fine).
2. **Android** — add app `com.solander.mobile`, download `google-services.json`
   to `android/app/` (the gradle plugin applies conditionally; builds work
   without it, push doesn't).
3. **iOS** — add app `com.solander.mobile`, download `GoogleService-Info.plist`
   to `ios/App/App/`. The iOS app needs the APNs token forwarding already
   wired in `AppDelegate.swift`.
4. **Apple** — generate an APNs Auth Key (`.p8`, Push Notifications
   capability) in the Apple Developer portal and upload it in Firebase
   (Project settings → Cloud Messaging → iOS app).
5. **Proxy** — generate a Firebase service-account private key and point
   `FCM_CREDENTIALS_PATH` at it (see `proxy/README.md`).

## Signing & store submission

v1 release builds are unsigned/ad-hoc dev builds for sideloading. Store
submission (Apple Developer Program, Google Play Console) is a follow-up and is
gated on Phase 2 (background push) completing — Phase 1 exits in the
bare-wrapper shape that App Store review flags. See the GitHub issues for app
icon replacement and store signing.

## License

Apache-2.0 — see `LICENSE`. The Chatto frontend it wraps is also Apache-2.0.
