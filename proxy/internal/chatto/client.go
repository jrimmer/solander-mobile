package chatto

// Chatto realtime WebSocket client for the WS-Gateway push proxy.
//
// Protocol (verified against the local chatto checkout):
//   1. open WS to `${serverURL}/api/realtime`
//   2. send RealtimeClientFrame{ hello { protocol_version: 2, bearer_token } }
//   3. send RealtimeClientFrame{ subscribe_events {} }
//   4. read RealtimeServerFrame messages; projection_event → notifications
//      arrive as RealtimeProjectionNotificationsReplace with a live `change`
//      (CREATED/DISMISSED + silent) — the transient notification_created /
//      notification_dismissed frames are RESERVED upstream and never emitted.
//
// Reconnect (review fix): transient closes reconnect with exponential backoff
// (cap 60s); AUTH failures (RealtimeError.fatal or RealtimeClose with
// reconnect=false, e.g. invalid/expired bearer token) are terminal — the
// client stops retrying and reports the failure so the proxy can drop the
// registration instead of looping on a dead token.

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/jrimmer/solander-mobile/proxy/internal/store"
)

const (
	helloPath      = "/api/realtime"
	maxBackoff     = 60 * time.Second
	initialBackoff = 500 * time.Millisecond
	pingInterval   = 25 * time.Second
	pongWait       = 30 * time.Second
)

// AuthFailureError marks a terminal WS auth rejection (dead/expired token).
type AuthFailureError struct {
	Code    string
	Message string
}

func (e *AuthFailureError) Error() string {
	return fmt.Sprintf("chatto realtime auth failure: %s (%s)", e.Code, e.Message)
}

// Manager owns the per-registration WS sessions.
type Manager struct {
	mu       sync.Mutex
	sessions map[string]*Client // key: registration.Key()
	dispatch *Dispatcher
	logger   *log.Logger
}

func NewManager(dispatch *Dispatcher, logger *log.Logger) *Manager {
	if logger == nil {
		logger = log.Default()
	}
	return &Manager{
		sessions: make(map[string]*Client),
		dispatch: dispatch,
		logger:   logger,
	}
}

// EnsureSession opens (or reuses) the WS for a registration.
//
// The map check+insert happens under the manager lock BEFORE dialing so two
// concurrent calls for the same key cannot both dial and race (review fix).
// The dial itself is outside the lock; a failed dial removes the inserted
// entry again.
func (m *Manager) EnsureSession(reg *store.Registration) error {
	key := reg.Key()
	m.mu.Lock()
	existing := m.sessions[key]
	if existing != nil && existing.alive() {
		m.mu.Unlock()
		return nil
	}
	cli := NewClient(reg, m.dispatch, m.logger)
	m.sessions[key] = cli
	m.mu.Unlock()

	if err := cli.Start(context.Background()); err != nil {
		// Remove our own entry on failure; terminal auth failures are routed
		// to OnAuthFailure so the store drops the dead-token registration.
		m.mu.Lock()
		if m.sessions[key] == cli {
			delete(m.sessions, key)
		}
		m.mu.Unlock()
		var authErr *AuthFailureError
		if errors.As(err, &authErr) && OnAuthFailure != nil {
			OnAuthFailure(key, authErr)
		}
		return err
	}
	go m.watch(cli, key)
	return nil
}

// CloseSession tears down the WS for a device token.
func (m *Manager) CloseSession(deviceToken string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for key, cli := range m.sessions {
		if cli.reg.DeviceToken == deviceToken {
			cli.stop()
			delete(m.sessions, key)
		}
	}
	return nil
}

// watch runs the client's run loop and handles reconnects / auth failures.
func (m *Manager) watch(cli *Client, key string) {
	for {
		err := cli.run()
		m.mu.Lock()
		current := m.sessions[key]
		if current != cli {
			// A newer client replaced us (re-register raced our exit) — leave
			// the current session alone.
			m.mu.Unlock()
			return
		}
		delete(m.sessions, key)
		m.mu.Unlock()

		var authErr *AuthFailureError
		switch {
		case err == nil || cli.stopped():
			// Clean stop (unregister) — no reconnect.
			return
		case errors.As(err, &authErr):
			// Terminal: drop the registration — retrying a dead bearer token
			// silently kills push (review fix).
			m.logger.Printf("chatto: dropping registration %s: %v", key, authErr)
			if OnAuthFailure != nil {
				OnAuthFailure(key, authErr)
			}
			return
		default:
			// Transient — reconnect with exponential backoff (cap maxBackoff),
			// honoring the server's suggested retry_after_ms when provided.
			backoff := cli.retryBackoff
			if backoff <= 0 {
				backoff = initialBackoff
			}
			if cli.retryAfterMs > 0 {
				backoff = time.Duration(cli.retryAfterMs) * time.Millisecond
			}
			m.logger.Printf("chatto: session %s closed (%v) — reconnecting in %s", key, err, backoff)
			select {
			case <-cli.stopCh:
				return
			case <-time.After(backoff):
			}
			next := cli.retryBackoff * 2
			if next > maxBackoff {
				next = maxBackoff
			}
			cli.retryBackoff = next
			if err := m.EnsureSession(cli.reg); err != nil {
				m.logger.Printf("chatto: reconnect failed for %s: %v", key, err)
				return
			}
			return
		}
	}
}

// OnAuthFailure is set by the proxy to remove the registration from the store
// when a WS auth failure is terminal.
var OnAuthFailure func(key string, err error)

// --- client ---

type Client struct {
	reg          *store.Registration
	dispatch     *Dispatcher
	logger       *log.Logger
	conn         *websocket.Conn
	stopCh       chan struct{}
	stopOnce     sync.Once
	mu           sync.Mutex
	retryBackoff time.Duration
	retryAfterMs uint32

	// dialOverride is a test seam that bypasses the public-IP dial guard
	// (loopback httptest servers). nil in production.
	dialOverride func(ctx context.Context, network, addr string) (net.Conn, error)
}

// stopped reports whether stop() has been called (guards ghost reconnects).
func (c *Client) stopped() bool {
	select {
	case <-c.stopCh:
		return true
	default:
		return false
	}
}

func NewClient(reg *store.Registration, dispatch *Dispatcher, logger *log.Logger) *Client {
	return &Client{
		reg:      reg,
		dispatch: dispatch,
		logger:   logger,
		stopCh:   make(chan struct{}),
	}
}

func (c *Client) alive() bool {
	if c.stopped() {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.conn != nil
}

func (c *Client) stop() {
	c.stopOnce.Do(func() { close(c.stopCh) })
	c.mu.Lock()
	if c.conn != nil {
		_ = c.conn.Close()
	}
	c.mu.Unlock()
}

// Start dials and begins the run loop (blocking).
func (c *Client) Start(ctx context.Context) error {
	if err := c.dial(ctx); err != nil {
		return err
	}
	go c.writePingLoop()
	return nil
}

// dial connects and performs the hello + subscribe_events handshake.
func (c *Client) dial(ctx context.Context) error {
	wsURL, err := realtimeURL(c.reg.ServerURL)
	if err != nil {
		return err
	}
	dialer := websocket.Dialer{
		HandshakeTimeout: 15 * time.Second,
	}
	if c.dialOverride != nil {
		// Test seam — bypasses the public-IP guard for loopback servers.
		dialer.NetDialContext = c.dialOverride
	} else if allowPrivateServers() {
		// DEV-ONLY: ALLOW_PRIVATE_SERVERS=1 bypasses the public-IP dial guard
		// (local Chatto servers for the U10 entry gate / local testing). Never
		// set in production — it re-opens the SSRF surface the guard closes.
		dialer.NetDialContext = (&net.Dialer{Timeout: 15 * time.Second}).DialContext
	} else {
		// Dial-time SSRF guard (review fix): the literal hostname passed the
		// handler's check; re-resolve here and reject private addresses so a
		// DNS-rebinding attack cannot redirect the WS to internal hosts.
		if err := verifyPublicHost(wsURL.Hostname()); err != nil {
			return fmt.Errorf("chatto: dial rejected %s: %w", wsURL.Host, err)
		}
		dialer.NetDialContext = publicDialContext
	}
	headers := map[string][]string{
		"Origin": {c.reg.ServerURL},
	}
	conn, resp, err := dialer.DialContext(ctx, wsURL.String(), headers)
	if err != nil {
		if resp != nil && resp.StatusCode == httpStatusUnauthorized {
			return &AuthFailureError{Code: "http-401", Message: err.Error()}
		}
		return err
	}
	c.mu.Lock()
	c.conn = conn
	c.mu.Unlock()

	if err := conn.WriteMessage(websocket.BinaryMessage, clientHelloFrame(c.reg.ChattoBearerToken)); err != nil {
		return err
	}
	if err := conn.WriteMessage(websocket.BinaryMessage, subscribeEventsFrame()); err != nil {
		return err
	}
	return nil
}

// run reads frames until stop or terminal failure.
func (c *Client) run() error {
	c.mu.Lock()
	conn := c.conn
	c.mu.Unlock()
	if conn == nil {
		return nil
	}
	_ = conn.SetReadDeadline(time.Now().Add(pongWait))
	conn.SetPongHandler(func(string) error {
		_ = conn.SetReadDeadline(time.Now().Add(pongWait))
		return nil
	})

	for {
		select {
		case <-c.stopCh:
			return nil
		default:
		}
		_, data, err := conn.ReadMessage()
		if err != nil {
			// A stop() close during a blocked ReadMessage looks like a
			// connection error — classify as a clean stop, not a transient
			// failure (review fix: no ghost reconnects after unregister).
			if c.stopped() {
				return nil
			}
			return err
		}
		// Chatto's liveness is app-level (pong/heartbeat frames delivered via
		// ReadMessage), so refresh the deadline after EVERY successful read —
		// otherwise every connection hard-times-out at pongWait (review fix).
		_ = conn.SetReadDeadline(time.Now().Add(pongWait))

		frame, err := decodeServerFrame(data)
		if err != nil {
			c.logger.Printf("chatto: undecodable frame for %s: %v", c.reg.UserID, err)
			continue
		}
		switch {
		case frame.err != nil && frame.err.fatal:
			return &AuthFailureError{Code: frame.err.code, Message: frame.err.message}
		case frame.err != nil && !frame.err.fatal:
			// Non-fatal error — log and continue reading (server decides).
			c.logger.Printf("chatto: non-fatal error for %s: %s %s", c.reg.UserID, frame.err.code, frame.err.message)
		case frame.close != nil && !frame.close.reconnect:
			return &AuthFailureError{Code: frame.close.code, Message: frame.close.message}
		case frame.close != nil && frame.close.reconnect:
			c.retryAfterMs = frame.close.retryAfterMs
			return fmt.Errorf("chatto: server requested reconnect (%s)", frame.close.code)
		case frame.kind == 9 && frame.projectionEvent != nil:
			if err := c.handleProjection(frame.projectionEvent); err != nil {
				return err
			}
		}
	}
}

// handleProjection extracts notification transitions and dispatches pushes.
// Also enforces userID<->bearer-token binding: the projection's viewer_upsert
// carries the server-authenticated user, which must match the registration's
// claimed userID (review residual fix — an attacker registering someone
// else's userID with their own token gets dropped on the first event).
func (c *Client) handleProjection(raw []byte) error {
	// RealtimeProjectionEvent: operations = field 5 (repeated).
	r := &wireReader{buf: raw}
	for !r.done() {
		tag, err := r.varint()
		if err != nil {
			return nil
		}
		field := int(tag >> 3)
		wireType := int(tag & 0x7)
		if field == 5 {
			opRaw, err := r.bytes()
			if err != nil {
				return nil
			}
			// Identity binding: viewer_upsert (operation field 3).
			if authedUserID := decodeViewerUserID(opRaw); authedUserID != "" &&
				authedUserID != c.reg.UserID {
				return &AuthFailureError{
					Code:    "identity-mismatch",
					Message: fmt.Sprintf("bearer token authenticates %s, registration claims %s", authedUserID, c.reg.UserID),
				}
			}
			rep := decodeProjectionOperation(opRaw)
			if rep == nil {
				continue
			}
			ev := notificationEventFromReplace(rep)
			if ev == nil || ev.notificationID == "" {
				continue
			}
			if !ev.created || ev.silent {
				continue // dismissals + DND/silent are not pushed in v1
			}
			if c.dispatch != nil {
				c.dispatch.Dispatch(c.reg.UserID, &NotificationEvent{
					NotificationID: ev.notificationID,
					RoomID:         ev.roomID,
					EventID:        ev.eventID,
					Silent:         ev.silent,
					Action:         ActionCreated,
					AppBadge:       ev.appBadge,
				})
			}
			continue
		}
		_ = r.skipField(wireType)
	}
	return nil
}

// decodeProjectionOperation parses one RealtimeProjectionOperation and
// returns the parsed notifications_replace when present (field 13).
func decodeProjectionOperation(raw []byte) *notificationsReplace {
	r := &wireReader{buf: raw}
	for !r.done() {
		tag, err := r.varint()
		if err != nil {
			return nil
		}
		field := int(tag >> 3)
		wireType := int(tag & 0x7)
		if field == 13 {
			b, err := r.bytes()
			if err != nil {
				return nil
			}
			return decodeNotificationsReplace(b)
		}
		_ = r.skipField(wireType)
	}
	return nil
}

// writePingLoop keeps the connection alive (application-level ping frames).
func (c *Client) writePingLoop() {
	ticker := time.NewTicker(pingInterval)
	defer ticker.Stop()
	for {
		select {
		case <-c.stopCh:
			return
		case <-ticker.C:
			c.mu.Lock()
			conn := c.conn
			c.mu.Unlock()
			if conn != nil {
				// RealtimePing{ nonce } wrapped in RealtimeClientFrame.ping (3).
				w := &wireWriter{}
				inner := &wireWriter{}
				inner.bytesField(1, []byte(time.Now().String()))
				w.bytesField(3, inner.buf)
				_ = conn.WriteMessage(websocket.BinaryMessage, w.buf)
			}
		}
	}
}

// realtimeURL builds the ws(s) URL for a server base URL.
func realtimeURL(serverURL string) (*url.URL, error) {
	u, err := url.Parse(strings.TrimRight(serverURL, "/") + helloPath)
	if err != nil {
		return nil, err
	}
	switch u.Scheme {
	case "https":
		u.Scheme = "wss"
	case "http":
		u.Scheme = "ws"
	default:
		return nil, fmt.Errorf("unsupported scheme %q", u.Scheme)
	}
	return u, nil
}

// allowPrivateServers reports whether the dev-only SSRF bypass is enabled.
func allowPrivateServers() bool {
	return os.Getenv("ALLOW_PRIVATE_SERVERS") == "1"
}

// verifyPublicHost rejects private/loopback hostnames (literal check).
func verifyPublicHost(hostname string) error {
	if strings.EqualFold(hostname, "localhost") ||
		strings.HasSuffix(strings.ToLower(hostname), ".localhost") {
		return fmt.Errorf("localhost not allowed")
	}
	if ip := net.ParseIP(hostname); ip != nil {
		if ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsUnspecified() {
			return fmt.Errorf("private address %s not allowed", hostname)
		}
	}
	return nil
}

// publicDialContext re-checks resolved IPs are public (DNS-rebinding guard).
func publicDialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	d := &net.Dialer{Timeout: 15 * time.Second}
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	ips, err := net.DefaultResolver.LookupIP(ctx, "ip", host)
	if err != nil {
		return nil, err
	}
	for _, ip := range ips {
		if ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsUnspecified() {
			return nil, fmt.Errorf("dial rejected: %s resolves to private address %s", host, ip)
		}
	}
	return d.DialContext(ctx, network, addr)
}

const httpStatusUnauthorized = 401
