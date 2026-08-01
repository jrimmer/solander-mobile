# WS-Gateway push proxy

The WS-Gateway push proxy delivers **background push notifications** to the
Solander Mobile app. Chatto's server only supports Web Push/VAPID (not
FCM/APNs), and iOS cannot keep a WebSocket alive in the background — so the
proxy holds a per-user WebSocket to each Chatto server (authenticated as the
user) and forwards realtime notification events to FCM (Android) and APNs
(iOS).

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
                    ┌────────────┴────────────┐
                    ▼                         ▼
              FCM (Android)             APNs (iOS)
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
| `FCM_CREDENTIALS_PATH` | *(none)* | Firebase service-account JSON (enables the FCM sender). |
| `APNS_KEY_PATH` | *(none)* | APNs `.p8` auth key (enables the APNs sender). |
| `APNS_KEY_ID` | *(none)* | APNs key ID (from the Apple Developer portal). |
| `APNS_TEAM_ID` | *(none)* | Apple team ID. |
| `APNS_TOPIC` | `com.solander.mobile` | App bundle ID. |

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
  "platform": "fcm"           // "fcm" | "apns"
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

## Firebase / APNs setup

- **FCM:** create a Firebase project, download the service-account JSON, point
  `FCM_CREDENTIALS_PATH` at it. The app needs the Android `google-services.json`
  wired into `android/app/` (U11).
- **APNs:** generate an APNs auth key (`.p8`) in the Apple Developer portal,
  record its Key ID, set `APNS_KEY_PATH`/`APNS_KEY_ID`/`APNS_TEAM_ID`.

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
