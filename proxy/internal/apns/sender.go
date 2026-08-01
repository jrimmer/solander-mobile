package apns

// APNs sender (stdlib HTTP/2 implementation).
//
// The plan named sideshow/apns2; that module is not available in the offline
// build environment, so this sender implements APNs directly:
//   1. Mint an ES256 JWT from the .p8 key (stdlib crypto/ecdsa) — cached
//      for ~50 minutes, refreshed before expiry.
//   2. POST to https://api.push.apple.com/3/device/{token} over HTTP/2
//      (Go's net/http negotiates h2 automatically with ForceAttemptHTTP2).
//
// Headers: authorization=Bearer <jwt>, apns-topic=<bundle id>,
// apns-push-type=alert, apns-priority=10.

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"sync"
	"time"

	"github.com/jrimmer/solander-mobile/proxy/internal/chatto"
)

const (
	apnsHost    = "https://api.push.apple.com/3/device/"
	jwtLifetime = 50 * time.Minute
)

// Config for APNs JWT (.p8) auth.
type Config struct {
	KeyPath string // APNS_KEY_PATH — .p8 ES256 private key
	KeyID   string // APNS_KEY_ID
	TeamID  string // APNS_TEAM_ID
	Topic   string // APNS_TOPIC — app bundle id
}

// Sender delivers APNs push notifications.
type Sender struct {
	cfg      Config
	http     *http.Client
	mu       sync.Mutex
	token    string
	tokenExp time.Time
}

func NewSender(cfg Config) (*Sender, error) {
	if cfg.KeyPath == "" || cfg.KeyID == "" || cfg.TeamID == "" {
		return nil, errors.New("apns: KeyPath, KeyID and TeamID are required")
	}
	// Validate the key loads at construction time.
	key, err := loadECKey(cfg.KeyPath)
	if err != nil {
		return nil, err
	}
	_ = key
	return &Sender{
		cfg:  cfg,
		http: &http.Client{Timeout: 15 * time.Second},
	}, nil
}

// Send delivers an alert push to one APNs device token.
func (s *Sender) Send(token string, ev *chatto.NotificationEvent) error {
	tok, err := s.jwt()
	if err != nil {
		return err
	}
	payload := map[string]any{
		"aps": map[string]any{
			"alert": map[string]string{
				"title": notificationTitle(ev),
				"body":  notificationBody(ev),
			},
			"badge": ev.AppBadge,
			"sound": "default",
		},
		"notificationID": ev.NotificationID,
		"roomID":         ev.RoomID,
		"eventID":        ev.EventID,
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}

	req, err := http.NewRequest(http.MethodPost, apnsHost+token, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+tok)
	if s.cfg.Topic != "" {
		req.Header.Set("apns-topic", s.cfg.Topic)
	}
	req.Header.Set("apns-push-type", "alert")
	req.Header.Set("apns-priority", "10")
	req.Header.Set("Content-Type", "application/json")

	resp, err := s.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if resp.StatusCode != http.StatusOK {
		// APNs error reasons: BadDeviceToken, Unregistered, DeviceTokenNotForTopic...
		var reason struct {
			Reason string `json:"reason"`
		}
		_ = json.Unmarshal(respBody, &reason)
		return fmt.Errorf("apns: send failed (%d): %s", resp.StatusCode, reason.Reason)
	}
	return nil
}

// jwt returns a cached ES256 JWT, refreshing before expiry.
func (s *Sender) jwt() (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.token != "" && time.Now().Before(s.tokenExp) {
		return s.token, nil
	}
	key, err := loadECKey(s.cfg.KeyPath)
	if err != nil {
		return "", err
	}
	now := time.Now()
	header := base64.RawURLEncoding.EncodeToString([]byte(
		`{"alg":"ES256","kid":"` + s.cfg.KeyID + `"}`))
	claims, err := json.Marshal(map[string]any{
		"iss": s.cfg.TeamID,
		"iat": now.Unix(),
	})
	if err != nil {
		return "", err
	}
	signingInput := header + "." + base64.RawURLEncoding.EncodeToString(claims)
	digest := sha256.Sum256([]byte(signingInput))
	r, ss, err := ecdsa.Sign(rand.Reader, key, digest[:])
	if err != nil {
		return "", err
	}
	sig := appendPadded(r.Bytes(), ss.Bytes(), key.Curve.Params().BitSize)
	s.token = signingInput + "." + base64.RawURLEncoding.EncodeToString(sig)
	s.tokenExp = now.Add(jwtLifetime)
	return s.token, nil
}

// appendPadded builds the fixed-width r||s ES256 signature.
func appendPadded(r, s []byte, bits int) []byte {
	size := (bits + 7) / 8
	out := make([]byte, size*2)
	copy(out[size-len(r):], r)
	copy(out[size*2-len(s):], s)
	return out
}

func loadECKey(path string) (*ecdsa.PrivateKey, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("apns: read key: %w", err)
	}
	block, _ := pem.Decode(raw)
	if block == nil {
		return nil, errors.New("apns: could not decode .p8 PEM")
	}
	key, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("apns: parse PKCS8 key: %w", err)
	}
	ecKey, ok := key.(*ecdsa.PrivateKey)
	if !ok || ecKey.Curve != elliptic.P256() {
		return nil, errors.New("apns: key is not ES256 (P-256)")
	}
	return ecKey, nil
}

func notificationTitle(ev *chatto.NotificationEvent) string {
	return "New notification"
}

func notificationBody(ev *chatto.NotificationEvent) string {
	if ev.RoomID != "" {
		return "You have a new notification in your server"
	}
	return "You have a new notification"
}
