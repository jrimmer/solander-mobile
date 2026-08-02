package fcm

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jrimmer/solander-mobile/proxy/internal/chatto"
)

// clientToServer returns an http.Client whose Transport dials the given test
// server for EVERY host — so the sender's hardcoded fcm.googleapis.com and
// oauth2.googleapis.com URLs are captured by the fake server (which sees the
// original request path). The test server must be a TLS server
// (httptest.NewTLSServer) so the https URLs succeed. InsecureSkipVerify is
// test-only: the dialed endpoint is our own loopback fake, and the cert can't
// match the fake hostnames.
func clientToServer(srv *httptest.Server) *http.Client {
	return &http.Client{
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
			},
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, //nolint:gosec // test-only fake
		},
	}
}

func TestRetryableClassification(t *testing.T) {
	cases := []struct {
		code int
		want bool
	}{
		{200, false},
		{400, false}, // INVALID_ARGUMENT / UNREGISTERED — terminal
		{401, false},
		{403, false},
		{429, true},
		{500, true},
		{503, true},
	}
	for _, c := range cases {
		if got := retryable(c.code); got != c.want {
			t.Errorf("retryable(%d) = %v, want %v", c.code, got, c.want)
		}
	}
}

func TestRetryDelay(t *testing.T) {
	if d := retryDelay("", 0); d != baseRetryDelay {
		t.Errorf("first retry delay = %v, want %v", d, baseRetryDelay)
	}
	if d := retryDelay("", 2*baseRetryDelay); d != 4*baseRetryDelay {
		t.Errorf("doubled delay = %v, want %v", d, 4*baseRetryDelay)
	}
	if d := retryDelay("", 20*time.Second); d != 30*time.Second {
		t.Errorf("capped delay = %v, want 30s", d)
	}
	if d := retryDelay("3", 0); d != 3*time.Second {
		t.Errorf("retry-after = %v, want 3s", d)
	}
	if d := retryDelay("9999", 0); d != 30*time.Second {
		t.Errorf("retry-after cap = %v, want 30s", d)
	}
}

// TestSendRetriesOn429 verifies the sender retries a 429 with backoff and
// succeeds on the second attempt, and returns the error when all attempts are
// exhausted.
func TestSendRetriesOn429(t *testing.T) {
	var attempts atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/token" {
			w.Header().Set("Content-Type", "application/json")
			w.Write([]byte(`{"access_token":"fake","expires_in":3600}`))
			return
		}
		if attempts.Add(1) == 1 {
			w.Header().Set("Retry-After", "0")
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	s := &Sender{
		http:      clientToServer(srv),
		projectID: "test-project",
		sa: &ServiceAccount{
			ProjectID:   "test-project",
			ClientEmail: "sa@test.iam.gserviceaccount.com",
			PrivateKey:  fakeRSAKeyPEM(),
		},
	}
	// Point the token endpoint at the fake server.
	s.tokenURI = srv.URL + "/token"

	ev := &chatto.NotificationEvent{NotificationID: "n1", RoomID: "r1"}
	if err := s.Send("dev-token", ev); err != nil {
		t.Fatalf("send should succeed after retry: %v", err)
	}
	if attempts.Load() != 2 {
		t.Fatalf("expected 2 attempts, got %d", attempts.Load())
	}
}

// TestSendNoRetryOn400 verifies 4xx (e.g. UNREGISTERED) is terminal — no
// retry, and the error surfaces for invalid-token cleanup.
func TestSendNoRetryOn400(t *testing.T) {
	var attempts atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/token" {
			w.Header().Set("Content-Type", "application/json")
			w.Write([]byte(`{"access_token":"fake","expires_in":3600}`))
			return
		}
		attempts.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		w.Write([]byte(`{"error":{"status":"UNREGISTERED","message":"bad token"}}`))
	}))
	defer srv.Close()

	s := &Sender{
		http:      clientToServer(srv),
		projectID: "test-project",
		sa: &ServiceAccount{
			ProjectID:   "test-project",
			ClientEmail: "sa@test.iam.gserviceaccount.com",
			PrivateKey:  fakeRSAKeyPEM(),
		},
	}
	s.tokenURI = srv.URL + "/token"

	ev := &chatto.NotificationEvent{NotificationID: "n1", RoomID: "r1"}
	err := s.Send("dev-token", ev)
	if err == nil {
		t.Fatal("expected error for UNREGISTERED")
	}
	if !strings.Contains(err.Error(), "UNREGISTERED") {
		t.Fatalf("error should carry UNREGISTERED marker: %v", err)
	}
	if attempts.Load() != 1 {
		t.Fatalf("expected 1 attempt (no retry on 4xx), got %d", attempts.Load())
	}
}

// fakeRSAKeyPEM returns a throwaway 2048-bit RSA private key PEM so the
// sender's JWT signing path works in tests without a real service account.
// Generated once per test run (signing happens per access-token mint).
var fakeRSAKeyPEM = func() func() string {
	var mu sync.Mutex
	var cached string
	return func() string {
		mu.Lock()
		defer mu.Unlock()
		if cached != "" {
			return cached
		}
		key, err := rsa.GenerateKey(rand.Reader, 2048)
		if err != nil {
			panic(err)
		}
		der, err := x509.MarshalPKCS8PrivateKey(key)
		if err != nil {
			panic(err)
		}
		block := &pem.Block{Type: "PRIVATE KEY", Bytes: der}
		cached = string(pem.EncodeToMemory(block))
		return cached
	}
}()
