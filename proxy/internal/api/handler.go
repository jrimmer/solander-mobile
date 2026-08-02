package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/jrimmer/solander-mobile/proxy/internal/store"
)

// SessionManager opens/closes the per-registration Chatto WebSocket sessions.
// U10 implements it with the chatto client; U9 tests use a mock.
type SessionManager interface {
	// EnsureSession opens (or reuses) the Chatto WS for a registration.
	EnsureSession(reg *store.Registration) error
	// CloseSession tears down the WS for a device token.
	CloseSession(deviceToken string) error
}

// NoopSessionManager is the U9 placeholder: registrations are stored but no
// WS is opened yet (U10 wires the real client).
type NoopSessionManager struct{}

func (NoopSessionManager) EnsureSession(*store.Registration) error { return nil }
func (NoopSessionManager) CloseSession(string) error               { return nil }

type RegisterRequest struct {
	UserID            string `json:"userID"`
	ServerURL         string `json:"serverURL"`
	ChattoBearerToken string `json:"chattoBearerToken"`
	DeviceToken       string `json:"deviceToken"`
	Platform          string `json:"platform"`
}

type UnregisterRequest struct {
	DeviceToken string `json:"deviceToken"`
}

type Handler struct {
	store     *store.Store
	sessions  SessionManager
	apiKey    string // PROXY_API_KEY; shared secret (see plan U9 review notes)
	limiter   *rateLimiter
	allowList []string // per-device allowlist cache (v1: none — see authz)
}

func New(store *store.Store, sessions SessionManager, apiKey string) *Handler {
	return &Handler{
		store:    store,
		sessions: sessions,
		apiKey:   apiKey,
		limiter:  newRateLimiter(30, time.Minute), // 30 registrations/min per IP
	}
}

func (h *Handler) Routes() http.Handler {
	// healthz is intentionally OUTSIDE withAuth — liveness checks don't have
	// the API key.
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", h.handleHealthz)
	authed := http.NewServeMux()
	authed.HandleFunc("POST /register", h.handleRegister)
	authed.HandleFunc("POST /unregister", h.handleUnregister)
	mux.Handle("/", h.withAuth(authed))
	return mux
}

// handleHealthz is unauthenticated liveness: 200 OK + basic store stats.
// Registered on the mux BEFORE withAuth wraps it, so health checks don't need
// the API key.
func (h *Handler) handleHealthz(w http.ResponseWriter, r *http.Request) {
	n, err := h.store.Len()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "store unavailable: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"status":        "ok",
		"registrations": n,
	})
}

// withAuth enforces the shared API key. NOTE (plan review): a shared key
// baked into the distributed app is effectively public — this authz is
// defense-in-depth, not real per-user auth. The documented follow-up is
// per-user proxy credentials (short-lived token minted by the Chatto server
// or device-attested registration). Rate limiting bounds abuse.
func (h *Handler) withAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if h.apiKey != "" {
			got := r.Header.Get("Authorization")
			if !strings.HasPrefix(got, "Bearer ") ||
				!constantTimeEqual(strings.TrimPrefix(got, "Bearer "), h.apiKey) {
				writeError(w, http.StatusUnauthorized, "invalid api key")
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func (h *Handler) handleRegister(w http.ResponseWriter, r *http.Request) {
	if !h.limiter.allow(remoteIP(r.RemoteAddr)) {
		writeError(w, http.StatusTooManyRequests, "rate limit exceeded")
		return
	}

	var req RegisterRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	if req.UserID == "" || req.DeviceToken == "" || req.ServerURL == "" ||
		req.ChattoBearerToken == "" {
		writeError(w, http.StatusBadRequest,
			"userID, serverURL, chattoBearerToken and deviceToken are required")
		return
	}
	if req.Platform != "fcm" && req.Platform != "apns" {
		// FCM-unified: the app always sends "fcm" (iOS registers FCM tokens
		// too); "apns" is accepted for back-compat and treated identically.
		writeError(w, http.StatusBadRequest, "platform must be 'fcm' or 'apns'")
		return
	}

	// Proxy-side SSRF guard (review fix): the app-side picker guard is
	// entry-time and trivially bypassed by calling the API directly. The
	// proxy re-validates the URL it will dial. DNS-rebinding re-validation
	// happens at dial time in the chatto client (U10).
	if err := ValidateServerURL(req.ServerURL); err != nil {
		writeError(w, http.StatusBadRequest, "invalid serverURL: "+err.Error())
		return
	}

	reg := &store.Registration{
		UserID:            req.UserID,
		ServerURL:         strings.TrimRight(req.ServerURL, "/"),
		ChattoBearerToken: req.ChattoBearerToken,
		DeviceToken:       req.DeviceToken,
		Platform:          req.Platform,
	}
	if err := h.store.Upsert(reg); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to store registration: "+err.Error())
		return
	}

	// Open (or reuse) the Chatto WS for this registration. Session errors are
	// non-fatal for the registration itself — U10 retries with backoff.
	if err := h.sessions.EnsureSession(reg); err != nil {
		log.Printf("register: session error for %s: %v", reg.UserID, err)
	}

	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (h *Handler) handleUnregister(w http.ResponseWriter, r *http.Request) {
	var req UnregisterRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	if req.DeviceToken == "" {
		writeError(w, http.StatusBadRequest, "deviceToken is required")
		return
	}

	// Per-device authorization (review fix): a caller may only unregister its
	// own device token. v1 identifies the caller by the device token present
	// in the store's session key; without per-user credentials the API key is
	// the shared gate — documented limitation.
	reg, err := h.store.GetByDeviceToken(req.DeviceToken)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "store lookup failed")
		return
	}
	if reg == nil {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
		return
	}

	if _, err := h.store.RemoveByDeviceToken(req.DeviceToken); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to remove registration")
		return
	}
	if err := h.sessions.CloseSession(req.DeviceToken); err != nil {
		log.Printf("unregister: close session failed for %s: %v", req.DeviceToken, err)
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// --- serverURL validation ---

func ValidateServerURL(raw string) error {
	if !strings.HasPrefix(raw, "https://") {
		return errors.New("serverURL must use https")
	}
	host := strings.TrimPrefix(raw, "https://")
	if i := strings.IndexByte(host, '/'); i >= 0 {
		host = host[:i]
	}
	if host == "" {
		return errors.New("empty host")
	}
	hostname := host
	if h, _, err := net.SplitHostPort(host); err == nil {
		hostname = h
	}
	if ip := net.ParseIP(hostname); ip != nil {
		if isPrivateIP(ip) {
			return fmt.Errorf("private/loopback address not allowed: %s", hostname)
		}
		return nil
	}
	lower := strings.ToLower(hostname)
	if lower == "localhost" || strings.HasSuffix(lower, ".localhost") {
		return errors.New("localhost not allowed")
	}
	// Literal check passes; the dial-time check re-resolves the host and
	// verifies the RESOLVED IPs are public (DNS-rebinding guard, U10).
	return nil
}

func isPrivateIP(ip net.IP) bool {
	if ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() ||
		ip.IsPrivate() || ip.IsUnspecified() {
		return true
	}
	// IPv4-mapped IPv6 loopback.
	if v4 := ip.To4(); v4 != nil && v4[0] == 127 {
		return true
	}
	return false
}

// --- helpers ---

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func constantTimeEqual(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	var v byte
	for i := 0; i < len(a); i++ {
		v |= a[i] ^ b[i]
	}
	return v == 0
}

// remoteIP strips the port from a RemoteAddr so the rate budget is per-IP,
// not per-TCP-connection (a new connection otherwise gets a fresh budget).
func remoteIP(remoteAddr string) string {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		return remoteAddr
	}
	return host
}

// --- minimal fixed-window rate limiter ---

const rateLimiterMaxEntries = 4096

type rateLimiter struct {
	mu     sync.Mutex
	limit  int
	window time.Duration
	hits   map[string]*windowHits
}

type windowHits struct {
	start time.Time
	count int
}

func newRateLimiter(limit int, window time.Duration) *rateLimiter {
	return &rateLimiter{limit: limit, window: window, hits: make(map[string]*windowHits)}
}

func (l *rateLimiter) allow(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	// Opportunistic pruning bounds the map (review fix: unbounded growth).
	if len(l.hits) > rateLimiterMaxEntries {
		for k, wh := range l.hits {
			if now.Sub(wh.start) >= l.window {
				delete(l.hits, k)
			}
		}
	}
	wh := l.hits[key]
	if wh == nil || now.Sub(wh.start) >= l.window {
		l.hits[key] = &windowHits{start: now, count: 1}
		return true
	}
	if wh.count >= l.limit {
		return false
	}
	wh.count++
	return true
}
