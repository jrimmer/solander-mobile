package fcm

// FCM v1 sender (stdlib HTTP implementation).
//
// The plan named the Firebase Admin Go SDK (firebase.google.com/go); that
// module is not available in the offline build environment, so this sender
// implements the same FCM v1 HTTP API directly:
//   1. Mint an OAuth2 access token from the service-account JSON
//      (JWT RS256, stdlib crypto/rsa) — 1h lifetime, cached.
//   2. POST { "message": {...} } to
//      https://fcm.googleapis.com/v1/projects/{project_id}/messages:send
//
// API: POST https://fcm.googleapis.com/v1/projects/<project>/messages:send
//   Authorization: Bearer <oauth token>
//   body: { "message": { "token": "...", "notification": {"title","body"},
//          "data": {...}, "android": {"priority":"high"}, "apns": {...} } }
//
// FCM-unified (Path B): the same sender serves both platforms. iOS devices
// register FCM tokens; the `apns` message block below configures how FCM
// relays to APNs on iOS (priority 10 = immediate).

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jrimmer/solander-mobile/proxy/internal/chatto"
)

// Retry posture: FCM v1 has no multicast endpoint (the 500/multicast ceiling
// was legacy /send; v1 messages:send is one token per POST). Batching here =
// the Dispatcher's bounded-concurrency fan-out plus per-message retry below.
const (
	// maxSendAttempts is the number of attempts per message on retryable
	// failures (429 quota, 5xx server errors).
	maxSendAttempts = 3
	// baseRetryDelay is the initial backoff; each retry doubles it.
	baseRetryDelay = 500 * time.Millisecond
)

// ServiceAccount is the subset of the Firebase service-account JSON used to
// mint access tokens.
type ServiceAccount struct {
	ProjectID   string `json:"project_id"`
	ClientEmail string `json:"client_email"`
	PrivateKey  string `json:"private_key"`
	TokenURI    string `json:"token_uri"`
}

const defaultTokenURI = "https://oauth2.googleapis.com/token"

// Sender sends FCM v1 push messages.
type Sender struct {
	http      *http.Client
	projectID string
	sa        *ServiceAccount
	// tokenURI overrides the OAuth2 token endpoint (tests / self-hosted
	// token proxies). Empty uses defaultTokenURI.
	tokenURI  string
	mu        sync.Mutex
	accessTok string
	accessExp time.Time
}

// NewSender loads the service account from path (FCM_CREDENTIALS_PATH).
func NewSender(path string) (*Sender, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("fcm: read credentials: %w", err)
	}
	var sa ServiceAccount
	if err := json.Unmarshal(raw, &sa); err != nil {
		return nil, fmt.Errorf("fcm: parse credentials: %w", err)
	}
	if sa.ProjectID == "" {
		return nil, errors.New("fcm: project_id missing from service account")
	}
	return &Sender{
		http:      &http.Client{Timeout: 15 * time.Second},
		projectID: sa.ProjectID,
		sa:        &sa,
	}, nil
}

// Send delivers a notification to one FCM device token.
func (s *Sender) Send(token string, ev *chatto.NotificationEvent) error {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	accessTok, err := s.accessToken(ctx)
	if err != nil {
		return err
	}
	payload := fcmMessage{
		Message: fcmMessageBody{
			Token: token,
			Notification: &fcmNotification{
				Title: notificationTitle(ev),
				Body:  notificationBody(ev),
			},
			Data: map[string]string{
				"notificationID": ev.NotificationID,
				"roomID":         ev.RoomID,
				"eventID":        ev.EventID,
				"badge":          fmt.Sprintf("%d", ev.AppBadge),
			},
			Android: &fcmAndroid{Priority: "high"},
			// APNs priority is a header in the FCM v1 schema (apns-priority),
			// not a body field — FCM relays it to APNs for iOS delivery.
			APNs: &fcmAPNs{Headers: map[string]string{"apns-priority": "10"}},
		},
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	url := fmt.Sprintf("https://fcm.googleapis.com/v1/projects/%s/messages:send", s.projectID)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+accessTok)
	req.Header.Set("Content-Type", "application/json")

	var retryAfter time.Duration
	for attempt := 1; attempt <= maxSendAttempts; attempt++ {
		resp, err := s.http.Do(req)
		if err != nil {
			return err
		}
		respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		code := resp.StatusCode
		_ = resp.Body.Close()
		if code == http.StatusOK {
			return nil
		}
		// FCM v1 error codes: UNREGISTERED / INVALID_ARGUMENT etc.
		var apiErr fcmError
		_ = json.Unmarshal(respBody, &apiErr)
		err = fmt.Errorf("fcm: send failed (%d): %s", code, apiErr.ErrorStatus())
		if !retryable(code) {
			return err
		}
		if attempt == maxSendAttempts {
			return err
		}
		// Honor Retry-After (seconds) when FCM sends it, else exponential
		// backoff. A fresh request body is required per attempt.
		retryAfter = retryDelay(resp.Header.Get("Retry-After"), retryAfter)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(retryAfter):
		}
		req, err = http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
		if err != nil {
			return err
		}
		req.Header.Set("Authorization", "Bearer "+accessTok)
		req.Header.Set("Content-Type", "application/json")
	}
	return nil
}

// retryable reports whether an FCM response code deserves a retry: 429 (rate
// limit / quota) and 5xx (server errors). 4xx client errors (including 400
// with UNREGISTERED) are terminal.
func retryable(code int) bool {
	return code == http.StatusTooManyRequests || code >= 500
}

// retryDelay resolves the wait before the next attempt: Retry-After seconds
// when present (capped), else double the previous delay (first retry uses
// baseRetryDelay).
func retryDelay(retryAfterHeader string, prev time.Duration) time.Duration {
	if retryAfterHeader != "" {
		if secs, err := strconv.Atoi(retryAfterHeader); err == nil && secs >= 0 {
			d := time.Duration(secs) * time.Second
			if d > 30*time.Second {
				return 30 * time.Second
			}
			return d
		}
	}
	if prev <= 0 {
		return baseRetryDelay
	}
	if prev*2 > 30*time.Second {
		return 30 * time.Second
	}
	return prev * 2
}

// accessToken mints (and caches for ~55min) an OAuth2 access token from the
// service-account key using a JWT RS256 assertion.
func (s *Sender) accessToken(ctx context.Context) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.accessTok != "" && time.Now().Before(s.accessExp) {
		return s.accessTok, nil
	}
	now := time.Now()
	header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`))
	uri := s.tokenURI
	if uri == "" {
		uri = defaultTokenURI
	}
	claims, err := json.Marshal(map[string]any{
		"iss":   s.sa.ClientEmail,
		"scope": "https://www.googleapis.com/auth/firebase.messaging",
		"aud":   uri,
		"iat":   now.Unix(),
		"exp":   now.Add(time.Hour).Unix(),
	})
	if err != nil {
		return "", err
	}
	signingInput := header + "." + base64.RawURLEncoding.EncodeToString(claims)
	sig, err := s.rsaSign(signingInput)
	if err != nil {
		return "", err
	}
	assertion := signingInput + "." + sig

	// RFC 7523 JWT-bearer grant: the assertion must be the compact JWT itself.
	// (A second base64url encoding was rejected by Google's token endpoint with
	// invalid_grant — review fix.)
	form := "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=" +
		url.QueryEscape(assertion)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, uri, strings.NewReader(form))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := s.http.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	var tok tokenResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, 8192)).Decode(&tok); err != nil {
		return "", err
	}
	if tok.AccessToken == "" {
		return "", fmt.Errorf("fcm: token endpoint returned no access_token (HTTP %d)", resp.StatusCode)
	}
	s.accessTok = tok.AccessToken
	expires := tok.ExpiresIn
	if expires <= 0 {
		expires = 3600 // default 1h when absent/zero
	}
	s.accessExp = now.Add(time.Duration(expires)*time.Second - 5*time.Minute)
	return s.accessTok, nil
}

func (s *Sender) rsaSign(input string) (string, error) {
	block, _ := pem.Decode([]byte(s.sa.PrivateKey))
	if block == nil {
		return "", errors.New("fcm: could not decode private key PEM")
	}
	key, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		if key2, err2 := x509.ParsePKCS1PrivateKey(block.Bytes); err2 == nil {
			key = key2
		} else {
			return "", fmt.Errorf("fcm: parse private key: %w", err)
		}
	}
	rsaKey, ok := key.(*rsa.PrivateKey)
	if !ok {
		return "", errors.New("fcm: service-account key is not RSA")
	}
	digest := sha256.Sum256([]byte(input))
	sig, err := rsa.SignPKCS1v15(rand.Reader, rsaKey, crypto.SHA256, digest[:])
	if err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(sig), nil
}

// --- FCM v1 payload types ---

type fcmMessage struct {
	Message fcmMessageBody `json:"message"`
}

type fcmMessageBody struct {
	Token        string            `json:"token"`
	Notification *fcmNotification  `json:"notification,omitempty"`
	Data         map[string]string `json:"data,omitempty"`
	Android      *fcmAndroid       `json:"android,omitempty"`
	APNs         *fcmAPNs          `json:"apns,omitempty"`
}

type fcmNotification struct {
	Title string `json:"title"`
	Body  string `json:"body"`
}

type fcmAndroid struct {
	Priority string `json:"priority"`
}

type fcmAPNs struct {
	Headers map[string]string `json:"headers,omitempty"`
}

type tokenResponse struct {
	AccessToken string `json:"access_token"`
	ExpiresIn   int    `json:"expires_in"`
}

type fcmError struct {
	Error fcmErrorDetail `json:"error"`
}

type fcmErrorDetail struct {
	Status  string `json:"status"`
	Message string `json:"message"`
}

func (e fcmError) ErrorStatus() string {
	if e.Error.Status != "" {
		return e.Error.Status + ": " + e.Error.Message
	}
	return e.Error.Message
}

// notificationTitle/Body derive push copy from the event. v1 generic copy —
// the Chatto notification kinds carry room/event references, not message
// text; content redaction is a documented privacy decision (review FYI).
func notificationTitle(ev *chatto.NotificationEvent) string {
	if ev.RoomID != "" {
		return "New notification"
	}
	return "New notification"
}

func notificationBody(ev *chatto.NotificationEvent) string {
	if ev.RoomID != "" {
		return "You have a new notification in your server"
	}
	return "You have a new notification"
}
