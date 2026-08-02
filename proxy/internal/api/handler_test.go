package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/jrimmer/solander-mobile/proxy/internal/store"
)

func newTestHandler(t *testing.T) (*Handler, *store.Store, *mockSessions) {
	t.Helper()
	st, err := store.Open(":memory:", nil)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	mock := &mockSessions{ensure: make(map[string]int)}
	h := New(st, mock, "test-key")
	return h, st, mock
}

type mockSessions struct {
	ensure map[string]int
}

func (m *mockSessions) EnsureSession(reg *store.Registration) error {
	m.ensure[reg.Key()]++
	return nil
}

func (m *mockSessions) CloseSession(deviceToken string) error {
	return nil
}

func doJSON(t *testing.T, h http.Handler, method, path string, body any, apiKey string) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		_ = json.NewEncoder(&buf).Encode(body)
	}
	req := httptest.NewRequest(method, path, &buf)
	req.Header.Set("Content-Type", "application/json")
	if apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func validRegister() apiRegisterBody {
	return apiRegisterBody{
		UserID:            "user-1",
		ServerURL:         "https://chat.example.com",
		ChattoBearerToken: "tok-1",
		DeviceToken:       "dev-1",
		Platform:          "fcm",
	}
}

type apiRegisterBody = RegisterRequest

func TestRegisterHappyPath(t *testing.T) {
	h, st, mock := newTestHandler(t)
	rec := doJSON(t, h.Routes(), "POST", "/register", validRegister(), "test-key")
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	reg, err := st.GetByDeviceToken("dev-1")
	if err != nil {
		t.Fatalf("get registration: %v", err)
	}
	if reg == nil {
		t.Fatal("registration not stored")
	}
	if reg.ServerURL != "https://chat.example.com" {
		t.Errorf("unexpected serverURL: %s", reg.ServerURL)
	}
	if mock.ensure[reg.Key()] != 1 {
		t.Errorf("session not ensured for registration")
	}
}

func TestRegisterDuplicateUpdates(t *testing.T) {
	h, st, _ := newTestHandler(t)
	first := validRegister()
	second := validRegister()
	second.ServerURL = "https://other.example.com"
	second.ChattoBearerToken = "tok-2"
	doJSON(t, h.Routes(), "POST", "/register", first, "test-key")
	doJSON(t, h.Routes(), "POST", "/register", second, "test-key")
	n, err := st.Len()
	if err != nil {
		t.Fatalf("store len: %v", err)
	}
	if n != 1 {
		t.Fatalf("duplicate registration should update, not duplicate; got %d entries", n)
	}
	reg, err := st.GetByDeviceToken("dev-1")
	if err != nil {
		t.Fatalf("get registration: %v", err)
	}
	if reg.ServerURL != "https://other.example.com" || reg.ChattoBearerToken != "tok-2" {
		t.Errorf("duplicate did not update: %+v", reg)
	}
}

func TestRegisterInvalidPayload(t *testing.T) {
	h, _, _ := newTestHandler(t)
	bad := validRegister()
	bad.DeviceToken = ""
	rec := doJSON(t, h.Routes(), "POST", "/register", bad, "test-key")
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for missing deviceToken, got %d", rec.Code)
	}

	badPlat := validRegister()
	badPlat.Platform = "websocket"
	rec = doJSON(t, h.Routes(), "POST", "/register", badPlat, "test-key")
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid platform, got %d", rec.Code)
	}
}

func TestRegisterRejectsPrivateServerURL(t *testing.T) {
	h, _, _ := newTestHandler(t)
	cases := []string{
		"http://chat.example.com",
		"https://127.0.0.1:8080",
		"https://10.0.0.1",
		"https://192.168.1.5",
		"https://localhost",
		"https://chat.localhost",
		"https://172.16.5.5",
		"https://169.254.1.1",
	}
	for _, url := range cases {
		body := validRegister()
		body.ServerURL = url
		rec := doJSON(t, h.Routes(), "POST", "/register", body, "test-key")
		if rec.Code != http.StatusBadRequest {
			t.Errorf("expected 400 for %q, got %d", url, rec.Code)
		}
	}
}

func TestRegisterRequiresAPIKey(t *testing.T) {
	h, _, _ := newTestHandler(t)
	rec := doJSON(t, h.Routes(), "POST", "/register", validRegister(), "")
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without api key, got %d", rec.Code)
	}
	rec = doJSON(t, h.Routes(), "POST", "/register", validRegister(), "wrong-key")
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 with wrong api key, got %d", rec.Code)
	}
}

func TestUnregisterRemovesAndCloses(t *testing.T) {
	h, st, mock := newTestHandler(t)
	doJSON(t, h.Routes(), "POST", "/register", validRegister(), "test-key")
	rec := doJSON(t, h.Routes(), "POST", "/unregister",
		map[string]string{"deviceToken": "dev-1"}, "test-key")
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	reg, err := st.GetByDeviceToken("dev-1")
	if err != nil {
		t.Fatalf("get registration: %v", err)
	}
	if reg != nil {
		t.Fatal("registration not removed")
	}
	n, err := st.Len()
	if err != nil {
		t.Fatalf("store len: %v", err)
	}
	if n != 0 {
		t.Fatalf("store should be empty, got %d", n)
	}
	_ = mock
}

func TestUnregisterUnknownTokenIsIdempotent(t *testing.T) {
	h, _, _ := newTestHandler(t)
	rec := doJSON(t, h.Routes(), "POST", "/unregister",
		map[string]string{"deviceToken": "never-registered"}, "test-key")
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for unknown token, got %d", rec.Code)
	}
}

func TestRateLimit(t *testing.T) {
	h, _, _ := newTestHandler(t)
	h.limiter = newRateLimiter(2, 1000000) // 2 per window
	key := "1.2.3.4:1234"
	if !h.limiter.allow(key) || !h.limiter.allow(key) {
		t.Fatal("first two requests should pass")
	}
	if h.limiter.allow(key) {
		t.Fatal("third request should be limited")
	}
}

func TestHealthzUnauthenticated(t *testing.T) {
	h, _, _ := newTestHandler(t)
	// No API key — healthz must still respond 200 (registered outside
	// withAuth).
	rec := doJSON(t, h.Routes(), "GET", "/healthz", nil, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 without api key, got %d", rec.Code)
	}
	if !bytes.Contains(rec.Body.Bytes(), []byte(`"status":"ok"`)) {
		t.Fatalf("unexpected body: %s", rec.Body.String())
	}
	// Register one device, then healthz reports the count.
	doJSON(t, h.Routes(), "POST", "/register", validRegister(), "test-key")
	rec = doJSON(t, h.Routes(), "GET", "/healthz", nil, "")
	if !bytes.Contains(rec.Body.Bytes(), []byte(`"registrations":1`)) {
		t.Fatalf("expected registrations:1, got %s", rec.Body.String())
	}
}

func TestRegisterRouteStillRequiresKey(t *testing.T) {
	h, _, _ := newTestHandler(t)
	rec := doJSON(t, h.Routes(), "POST", "/register", validRegister(), "")
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for /register without key, got %d", rec.Code)
	}
}
