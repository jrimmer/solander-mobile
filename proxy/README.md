# WS-Gateway push proxy

The WS-Gateway push proxy delivers **background push notifications** to the
Solander Mobile app. Chatto's server only supports Web Push/VAPID (not
FCM/APNs), and iOS cannot keep a WebSocket alive in the background — so the
proxy holds a per-user WebSocket to each Chatto server (authenticated as the
user) and forwards realtime notification events to FCM.

**Push architecture (Path B / FCM-unified):** the proxy talks ONLY to FCM.
Android devices receive FCM natively; iOS devices register FCM tokens and FCM
relays to APNs using the APNs `.p8` key uploaded in the Firebase console. The
proxy has no APNs integration.

## Architecture

```
Solander app ──POST /register──▶ WS-Gateway (Go)
   {userID, serverURL,           │  per-user+server Chatto WS
    chattoBearerToken,           │  (hello + subscribe_events,
    deviceToken, platform}       │   projection stream)
                                 ▼
                        notification_created
                        (notifications_replace change)
                                 │
                                 ▼
                             FCM (both platforms)
   Android: native  ·  iOS: FCM → APNs relay (.p8 in Firebase console)
```

## Running (dev)

```bash
cd proxy
go build ./cmd/proxy
PROXY_API_KEY=dev-key ./proxy
```

Registrations live in memory (v1) — the app re-registers on launch.

## Configuration (env vars)

| Variable | Default | Purpose |
|----------|---------|---------|
| `PORT` | `8080` | HTTP listen port |
| `PROXY_API_KEY` | *(none)* | Shared secret for the registration API. When set, clients must send `Authorization: Bearer <key>`. Note: a key baked into a distributed app is effectively public — per-user proxy credentials (short-lived token minted by the Chatto server) are the documented follow-up. |
| `FCM_CREDENTIALS_PATH` | *(none)* | Firebase service-account JSON (enables the FCM sender — the ONLY sender; both platforms deliver through FCM). |

## Registration API

Both endpoints require `Authorization: Bearer <PROXY_API_KEY>` when the key is
configured.

### `POST /register`

```json
{
  "userID": "user-1",
  "serverURL": "https://chat.example.com",
  "chattoBearerToken": "…",
  "deviceToken": "…",
  "platform": "fcm"           // both platforms register FCM tokens
}
```

- 200 on success (opens/reuses the user's Chatto WS).
- 400 for invalid payloads, non-https or private/loopback `serverURL`
  (SSRF guard — the proxy re-validates the URL it dials, and re-checks
  resolved IPs at dial time against DNS rebinding).
- 401 without a valid API key; 429 over the rate limit.

### `POST /unregister`

```json
{ "deviceToken": "…" }
```

Removes the registration and closes its WS. Idempotent.

## TLS

v1 runs behind a TLS-terminating reverse proxy (Caddy or nginx). The app
refuses plain-HTTP proxy URLs (https required), so terminate TLS before
public exposure. Example Caddy:

```
proxy.example.com {
    reverse_proxy localhost:8080
}
```

## Firebase setup

One Firebase project serves both platforms (FCM-unified):

1. **Create a Firebase project** (Spark free tier is fine).
2. **Android:** add an Android app `com.solander.mobile`, download
   `google-services.json`, place it at `android/app/google-services.json`
   (the gradle plugin applies conditionally — builds work without it, push
   doesn't).
3. **iOS:** add an iOS app `com.solander.mobile`, download
   `GoogleService-Info.plist`, place it at
   `ios/App/App/GoogleService-Info.plist`.
4. **APNs key:** in the Apple Developer portal generate an APNs Auth Key
   (`.p8`, Push Notifications capability), then upload it in the Firebase
   console under **Project settings → Cloud Messaging → iOS app**.
5. **Service account:** Project settings → Service accounts → Generate new
   private key → point `FCM_CREDENTIALS_PATH` at the downloaded JSON.

The proxy needs only the service-account JSON (step 5); the `.p8` lives in
Firebase, never in the proxy.

## Trust & security posture (v1)

- The proxy holds the user's full Chatto bearer token in **plaintext in
  memory** — an accepted v1 constraint. At-rest protection (SQLCipher /
  keychain-backed encryption) is specified for the SQLite persistence
  follow-up, together with token revocation on WS auth failure.
- **Identity binding:** the proxy verifies the bearer token against the
  claimed `userID` — the first realtime projection event carries the
  server-authenticated viewer (`viewer_upsert`), and a mismatch drops the
  registration (a token cannot be used to register someone else's userID).
- The proxy authenticates as the user on the realtime WS and receives the
  full event stream; non-notification frames are discarded at the earliest
  point. The app should default to a **user-configured proxy URL** (self-host
  per instance); a vendor-operated default requires documented guarantees
  (see the plan's trust-boundary decision).
- Invalid device tokens (uninstall) are removed on send failure (and their WS
  closed); terminal WS auth failures (expired/revoked Chatto tokens or an
  identity mismatch) drop the registration instead of retrying with a dead
  token; registrations expire after 14 days without a re-registration (TTL
  backstop).

## Deployment & scaling

Single-instance Docker deployment (`docker-compose.yml`). Horizontal scaling,
connection pooling, and multi-instance state (Redis for WS session affinity)
are deferred — one WS per (user, server) is accepted for v1. See the plan's
Risks table for the documented scaling ceiling.

## Docker

```bash
docker compose up -d
```

Builds the multi-stage image (distroless runtime) and runs the proxy with the
env vars from the `.env` file (see `docker-compose.yml`).
