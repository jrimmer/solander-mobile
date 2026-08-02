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

## Architecture: the proxy impersonates the user

The server does **not** route anything to Firebase. The proxy is a *client to
Chatto*, not a modification of it — it authenticates as the user and turns the
user's own realtime events into FCM pushes. The server just sees one more
logged-in client per user.

```
Solander app ──POST /register──▶ WS-Gateway (Go)
   {userID, serverURL,           │  ONE WS per (user, server)
    chattoBearerToken,           │  (hello + subscribe_events,
    deviceToken(FCM),            │   projection stream)
    platform: "fcm"}             │
                                 ▼
                        chatto realtime events
                        (notifications_replace
                         projection, CREATED change)
                                 │
                                 ▼
                              FCM (both platforms)
   Android: native  ·  iOS: FCM → APNs relay (.p8 in Firebase console)
```

### The flow, step by step

1. **The app gives the proxy its Chatto credentials.** After sign-in the app
   captures the Chatto bearer token (SecureStorage) and `registerForPush()`
   (`src/lib/push.ts`) does:
   - get an **FCM device token** from Firebase (`@capacitor-firebase/messaging`);
   - `POST /register` to the proxy with
     `{userID, serverURL, chattoBearerToken, deviceToken, platform:"fcm"}`.
2. **The proxy opens a WebSocket to the Chatto server as the user.** The
   realtime client (`internal/chatto/client.go`) connects to
   `${serverURL}/api/realtime`, sends `RealtimeClientHello` with the user's
   bearer token, then `subscribe_events` — exactly like the app's own realtime
   client. Chatto sees a normal authenticated user.
3. **The proxy watches for notification events.** When someone sends the user a
   message, Chatto's realtime stream emits a `RealtimeProjectionNotificationsReplace`
   with change `CREATED` (plus `silent`/room/event refs and the summed
   per-room badge). The `Client.handleProjection` extracts the transition and
   also enforces **identity binding**: the first projection's `viewer_upsert`
   carries the server-authenticated user, which must match the claimed
   `userID` — a token cannot be used to register someone else's userID.
4. **The proxy pushes to FCM — not APNs directly.** The `Dispatcher` looks up
   every registered device for that user and sends to each FCM token
   (`internal/fcm/sender.go`, FCM v1 HTTP API with a service-account JWT):
   - **Android** → delivered natively via FCM;
   - **iOS** → the device registered an *FCM* token; FCM's built-in relay to
     APNs delivers it (upload the APNs `.p8` key once in the Firebase console).
5. **The app receives it.** `@capacitor-firebase/messaging` delivers the
   notification even when the app is backgrounded or killed — what a plain
   WebView/WKWebView cannot do (iOS suspends the WebView, killing any JS
   WebSocket).

### Why the server doesn't change

| Piece | Who provides it |
|-------|-----------------|
| Chatto server | **Unchanged.** Still only does Web Push + its own realtime WS. It sees one more client per user (the proxy). |
| WebSocket→FCM bridge | **The proxy** (this repo). |
| FCM delivery | **Firebase** (a free Spark project; one per app). |
| APNs delivery (iOS) | **Firebase's relay** — upload the APNs key once in the Firebase console. |

---

## Optimizations (2026-08-02)

### 1. SQLite persistence — `modernc.org/sqlite` (pure Go, no CGO)

The v1 store was an in-memory map: **registrations were lost on restart**, so
every device re-registered at once (a thundering herd after a deploy). Now:

- Registrations live in a SQLite database (`DB_PATH`, default
  `solander-proxy.db`; `":memory:"` for ephemeral dev). WAL mode +
  busy-timeout pragmas. Schema: one row per `(user_id, device_token)` with
  `registered_at`/`expires_at` unix seconds.
- The TTL backstop (14 days) is enforced by the hourly sweep *and* survives
  restarts — a dead client (uninstall, lost token) can't hold a Chatto WS and
  its bearer token forever, even across proxy restarts.
- A restart no longer drops every live device at once.

**At-rest encryption (AES-256-GCM):** set `PROXY_DB_KEY` (hex-encoded 32-byte
key) and Chatto bearer tokens are stored as `enc:v1:<base64 iv+ciphertext>`
instead of plaintext — the DB file no longer leaks tokens to anyone who can
read it, without needing SQLCipher (CGO). With the key unset the proxy logs a
loud plaintext-at-rest warning (dev only). Key mismatches are loud: reading an
encrypted row without the key (or vice versa) errors instead of returning
garbage. Generate one with `openssl rand -hex 32`.

### 2. Session dedup — ONE WS per (user, server)

v1 opened **one WS per registration**: a user with N devices opened N sockets
to Chatto for identical event streams. Now `Manager` keys sessions by
`SessionKey(userID, serverURL)`:

- a `session` holds one `Client` + a set of device tokens sharing it;
- a second device of the same (user, server) **attaches to the existing
  socket** — no new dial;
- `CloseSession(deviceToken)` detaches one device and tears the WS down only
  when the **last** device leaves;
- a re-registration with a rotated bearer token refreshes the shared client
  (`setBearerToken`) so reconnects authenticate with the fresh token;
- a terminal auth failure (`OnAuthFailure(userID, serverURL, err)`) drops the
  whole (user, server) session via `store.RemoveByUserServer` — every device
  of a dead token goes at once.

One socket per (user, server) is also the honest scaling unit: the socket
count is bounded by *users × servers*, not devices × servers.

### 3. FCM fan-out: bounded concurrency + retry

FCM v1 has **no multicast endpoint** (the old 500/request `registration_ids`
batch was the legacy API, retired). "Batching" is therefore:

- **Bounded-concurrency fan-out** — `Dispatcher.Dispatch` sends to all of a
  user's devices through a semaphore (max 16 in-flight) so a room-wide burst
  doesn't exhaust connections or trip FCM quota in a herd;
- **Per-message retry with backoff** — `fcm.Sender.Send` retries up to 3
  attempts on **429 / 5xx**, doubling delay from 500 ms (cap 30 s), and honors
  the `Retry-After` header. 4xx (e.g. `UNREGISTERED` from an uninstalled app)
  is terminal — the error surfaces to the proxy's invalid-token hook, which
  removes the registration and detaches the device.

### 4. Health endpoint

`GET /healthz` is **unauthenticated** (registered outside the API-key gate) and
returns `{"status":"ok","registrations":N}` — for load balancers and `docker
healthcheck`. Everything else stays behind `Authorization: Bearer
<PROXY_API_KEY>`.

### 5. Metrics seam

`Manager.SessionCount()` exposes live-session counts (wired into the health
check / future Prometheus export). A full `/metrics` endpoint is a documented
follow-up.

---

## Running (dev)

```bash
cd proxy
go build ./cmd/proxy
PROXY_API_KEY=dev-key ./proxy
```

Registrations persist in `solander-proxy.db` (delete the file to reset).

## Configuration (env vars)

| Variable | Default | Purpose |
|----------|---------|---------|
| `PORT` | `8080` | HTTP listen port |
| `DB_PATH` | `solander-proxy.db` | SQLite database file (`":memory:"` = ephemeral) |
| `PROXY_DB_KEY` | *(none)* | hex 32-byte AES-256 key; when set, Chatto bearer tokens are **encrypted at rest**. Unset = plaintext (dev warning). |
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

Removes the registration and detaches its device from the shared WS (closing
it when it was the last device). Idempotent.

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
2. **Android:** add an Android app `app.solander.mobile`, download
   `google-services.json`, place it at `android/app/google-services.json`
   (the gradle plugin applies conditionally — builds work without it, push
   doesn't).
3. **iOS:** add an iOS app `app.solander.mobile`, download
   `GoogleService-Info.plist`, place it at
   `ios/App/App/GoogleService-Info.plist`.
4. **APNs key:** in the Apple Developer portal generate an APNs Auth Key
   (`.p8`, Push Notifications capability), then upload it in the Firebase
   console under **Project settings → Cloud Messaging → iOS app**.
5. **Service account:** Project settings → Service accounts → Generate new
   private key → point `FCM_CREDENTIALS_PATH` at the downloaded JSON.

The proxy needs only the service-account JSON (step 5); the `.p8` lives in
Firebase, never in the proxy.

## Trust & security posture

- The proxy holds the user's full Chatto bearer token. **At rest it is
  AES-256-GCM encrypted when `PROXY_DB_KEY` is set** (recommended); in memory
  it is plaintext (accepted — the proxy authenticates as the user on the
  realtime WS). Token revocation on WS auth failure drops the whole
  (user, server) session.
- **Identity binding:** the proxy verifies the bearer token against the
  claimed `userID` — the first realtime projection event carries the
  server-authenticated viewer (`viewer_upsert`), and a mismatch drops the
  session (a token cannot be used to register someone else's userID).
- The proxy authenticates as the user on the realtime WS and receives the
  full event stream; non-notification frames are discarded at the earliest
  point. The app should default to a **user-configured proxy URL** (self-host
  per instance); a vendor-operated default requires documented guarantees
  (see the plan's trust-boundary decision).
- Invalid device tokens (uninstall) are removed on send failure (and their
  device detached from the shared WS); terminal WS auth failures
  (expired/revoked Chatto tokens or an identity mismatch) drop the whole
  (user, server) registration set instead of retrying with a dead token;
  registrations expire after 14 days without a re-registration (TTL backstop,
  swept hourly).

## Scaling & the documented ceiling

**Current posture:** one WS per (user, server) is bounded by users × servers
— fine for a self-hosted Chatto instance at tens-to-hundreds of concurrent
users on one host. Registrations persist in SQLite (single-instance).

**What is deliberately deferred** (see the plan's Risks table):

- **Multi-instance / horizontal scaling.** Running >1 proxy instance needs:
  - a shared registration store (SQLite → Postgres, or SQLite read replicas);
  - **WS session affinity** — a user's socket lives on instance A; the app
    must reach A or the router must know where the socket is (Redis-backed
    session registry / pub-sub);
  - cross-instance fan-out when the Chatto WS lives on a different instance
    than where a device registered.
  This is the big-ticket item and is **not worth it** until there's evidence
  of >1 host or hundreds of concurrent users.
- **Connection pooling** of Chatto WS (many users, one host) — deferred; the
  per-(user, server) socket is already the minimum viable unit.
- **Cross-server badge aggregation** (summing unread across configured
  servers for the app badge) — deferred to match Chatto desktop's per-server
  behavior first.

**Priority order if you revisit this:** (1) SQLite + encrypted tokens —
done; (2) per-user proxy credentials instead of the shared API key — the
next capability gap; (3) session dedup — done; (4) FCM retry/batching —
done; (5) Redis/multi-instance — only with real scale evidence.

## Docker

```bash
docker compose up -d
```

Builds the multi-stage image (distroless runtime) and runs the proxy with the
env vars from the `.env` file (see `docker-compose.yml`). Add
`PROXY_DB_KEY` and a persistent volume for the DB file to the compose file
for production.

### Published image (GHCR)

CI publishes the image automatically on every `proxy/**` change on `main`
and on `proxy-*` tags (`.github/workflows/proxy.yml`):

```bash
docker pull ghcr.io/jrimmer/solander-mobile/solander-proxy:main
# or a pinned tag, e.g. ghcr.io/jrimmer/solander-mobile/solander-proxy:proxy-0.1.0
```

The image name follows the repo, so the pull path is
`ghcr.io/<owner>/<repo>/solander-proxy:<tag>`. Tags: `main` (latest main),
`sha-<short>` (each build), `proxy-*` (tag releases). To pin a deploy to a
specific commit use the `sha-` tag; to cut a release build tag
`proxy-<version>` on the commit.

## Verifying FCM credentials

```bash
cd proxy && go run ./cmd/fcmcheck
```

Loads the service-account JSON, mints an OAuth2 token, and POSTs one message
with a deliberately-invalid device token. "credential OK" = FCM returned the
expected INVALID_ARGUMENT (proves the JWT + token + auth chain works).

### End-to-end device delivery (fcmsend)

```bash
cd proxy && FCM_CREDENTIALS_PATH=creds/firebase-service-account.json \
  go run ./cmd/fcmsend <real-device-token>
```

Sends a **real** push through the proxy's own `fcm.Sender` code path to a real
FCM device token (extract one from the app: Android keeps it in the app's
`shared_prefs/com.google.android.gms.appid.xml`). "fcmsend OK" = FCM accepted
HTTP 200; the device's `logcat` should show
`FirebaseMessagingPlugin: Notifying listeners for event notificationReceived`
when the app is in the foreground. This is the delivery-chain verification:
proxy sender → FCM → device.
