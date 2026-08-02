package store

// SQLite-backed registration store (modernc.org/sqlite — pure Go, no CGO).
//
// Replaces the v1 in-memory map so registrations survive proxy restarts (the
// app still re-registers on launch, but a restart no longer drops every live
// device at once — avoiding a thundering-herd reconnect).
//
// At-rest protection: when the proxy is opened with a non-nil dbKey, the
// Chatto bearer token column is encrypted with AES-256-GCM before write
// (enc:v1:<base64 iv+ciphertext>) and decrypted on read. With a nil key
// (dev), tokens are stored in plaintext and a warning is logged by the
// caller. This is the documented follow-up to the v1 plaintext-in-memory
// posture: the DB file no longer leaks bearer tokens to anyone who can read
// it, without requiring SQLCipher (CGO) — modernc.org/sqlite is pure Go.

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"time"

	_ "modernc.org/sqlite" // registers the "sqlite" driver
)

const (
	// sqliteDriver is the database/sql driver name registered by
	// modernc.org/sqlite.
	sqliteDriver = "sqlite"
	// encPrefix marks an encrypted-at-rest token value.
	encPrefix = "enc:v1:"
)

const schema = `
CREATE TABLE IF NOT EXISTS registrations (
	user_id             TEXT NOT NULL,
	server_url          TEXT NOT NULL,
	chatto_bearer_token TEXT NOT NULL,
	device_token        TEXT NOT NULL,
	platform            TEXT NOT NULL,
	registered_at       INTEGER NOT NULL,
	expires_at          INTEGER NOT NULL,
	PRIMARY KEY (user_id, device_token)
);
CREATE INDEX IF NOT EXISTS idx_registrations_device ON registrations(device_token);
CREATE INDEX IF NOT EXISTS idx_registrations_user ON registrations(user_id);
`

// Store is a SQLite-backed registration store.
type Store struct {
	db  *sql.DB
	key []byte // nil = plaintext at rest (dev)
}

// Open opens (or creates) the SQLite database at path and applies the
// schema. path may be ":memory:" for an in-memory database (tests/dev).
//
// dbKey, when non-nil, enables AES-256-GCM encryption of the Chatto bearer
// token at rest. Pass nil to store tokens in plaintext (dev only).
func Open(path string, dbKey []byte) (*Store, error) {
	dsn := path
	if path == ":memory:" {
		// A shared-cache in-memory DB: multiple connections (the pool) all
		// see the same database. WAL is meaningless for :memory:, so the
		// journal pragma is skipped there.
		dsn = "file::memory:?cache=shared"
	} else {
		dsn = "file:" + path +
			"?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=foreign_keys(1)"
	}
	db, err := sql.Open(sqliteDriver, dsn)
	if err != nil {
		return nil, fmt.Errorf("store: open %s: %w", path, err)
	}
	if _, err := db.Exec(schema); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("store: schema: %w", err)
	}
	return &Store{db: db, key: dbKey}, nil
}

// Close releases the database.
func (s *Store) Close() error { return s.db.Close() }

// --- registration rows ---

type regRow struct {
	userID      string
	serverURL   string
	bearerToken string
	deviceToken string
	platform    string
	registered  int64 // unix seconds
	expires     int64 // unix seconds
}

func (s *Store) rowToRegistration(r regRow) (*Registration, error) {
	tok, err := s.decrypt(r.bearerToken)
	if err != nil {
		return nil, fmt.Errorf("store: decrypt token for %s: %w", r.deviceToken, err)
	}
	return &Registration{
		UserID:            r.userID,
		ServerURL:         r.serverURL,
		ChattoBearerToken: tok,
		DeviceToken:       r.deviceToken,
		Platform:          r.platform,
		RegisteredAt:      time.Unix(r.registered, 0).UTC(),
		ExpiresAt:         time.Unix(r.expires, 0).UTC(),
	}, nil
}

func (s *Store) registrationToRow(reg *Registration) (regRow, error) {
	tok, err := s.encrypt(reg.ChattoBearerToken)
	if err != nil {
		return regRow{}, fmt.Errorf("store: encrypt token for %s: %w", reg.DeviceToken, err)
	}
	return regRow{
		userID:      reg.UserID,
		serverURL:   reg.ServerURL,
		bearerToken: tok,
		deviceToken: reg.DeviceToken,
		platform:    reg.Platform,
		registered:  reg.RegisteredAt.Unix(),
		expires:     reg.ExpiresAt.Unix(),
	}, nil
}

const upsertSQL = `
INSERT INTO registrations
	(user_id, server_url, chatto_bearer_token, device_token, platform,
	 registered_at, expires_at)
VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(user_id, device_token) DO UPDATE SET
	server_url = excluded.server_url,
	chatto_bearer_token = excluded.chatto_bearer_token,
	platform = excluded.platform,
	registered_at = excluded.registered_at,
	expires_at = excluded.expires_at`

// Upsert adds or replaces the registration for a (user, device) key. The
// same device token re-registered (token refresh, server change) updates in
// place rather than duplicating. Each upsert extends the TTL.
func (s *Store) Upsert(reg *Registration) error {
	if reg.RegisteredAt.IsZero() {
		reg.RegisteredAt = time.Now().UTC()
	}
	reg.ExpiresAt = reg.RegisteredAt.Add(RegistrationTTL)
	row, err := s.registrationToRow(reg)
	if err != nil {
		return err
	}
	_, err = s.db.Exec(upsertSQL, row.userID, row.serverURL, row.bearerToken,
		row.deviceToken, row.platform, row.registered, row.expires)
	if err != nil {
		return fmt.Errorf("store: upsert %s/%s: %w", reg.UserID, reg.DeviceToken, err)
	}
	return nil
}

const selectRowSQL = `
SELECT user_id, server_url, chatto_bearer_token, device_token, platform,
       registered_at, expires_at
FROM registrations `

// RemoveExpired deletes registrations past their TTL and returns the removed
// entries so the caller can close their WS sessions.
func (s *Store) RemoveExpired(now time.Time) ([]*Registration, error) {
	rows, err := s.db.Query(selectRowSQL+"WHERE expires_at <= ?", now.Unix())
	if err != nil {
		return nil, fmt.Errorf("store: select expired: %w", err)
	}
	defer rows.Close()
	var expired []regRow
	for rows.Next() {
		var r regRow
		if err := rows.Scan(&r.userID, &r.serverURL, &r.bearerToken,
			&r.deviceToken, &r.platform, &r.registered, &r.expires); err != nil {
			return nil, fmt.Errorf("store: scan expired: %w", err)
		}
		expired = append(expired, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(expired) == 0 {
		return nil, nil
	}
	out := make([]*Registration, 0, len(expired))
	for _, r := range expired {
		reg, err := s.rowToRegistration(r)
		if err != nil {
			return nil, err
		}
		out = append(out, reg)
		if _, err := s.db.Exec(
			"DELETE FROM registrations WHERE user_id = ? AND device_token = ?",
			r.userID, r.deviceToken); err != nil {
			return nil, fmt.Errorf("store: delete expired %s: %w", r.deviceToken, err)
		}
	}
	return out, nil
}

// RemoveByDeviceToken removes a registration by device token and returns
// whether one was removed.
func (s *Store) RemoveByDeviceToken(deviceToken string) (bool, error) {
	res, err := s.db.Exec("DELETE FROM registrations WHERE device_token = ?", deviceToken)
	if err != nil {
		return false, fmt.Errorf("store: remove by device token: %w", err)
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

// RemoveByUserServer removes every registration for a (user, server) pair and
// returns the removed entries (used on terminal WS auth failure — the whole
// session is dead, so every device of that user+server must go).
func (s *Store) RemoveByUserServer(userID, serverURL string) ([]*Registration, error) {
	rows, err := s.db.Query(selectRowSQL+
		"WHERE user_id = ? AND server_url = ?", userID, serverURL)
	if err != nil {
		return nil, fmt.Errorf("store: select by user+server: %w", err)
	}
	defer rows.Close()
	var found []regRow
	for rows.Next() {
		var r regRow
		if err := rows.Scan(&r.userID, &r.serverURL, &r.bearerToken,
			&r.deviceToken, &r.platform, &r.registered, &r.expires); err != nil {
			return nil, fmt.Errorf("store: scan by user+server: %w", err)
		}
		found = append(found, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(found) == 0 {
		return nil, nil
	}
	out := make([]*Registration, 0, len(found))
	for _, r := range found {
		reg, err := s.rowToRegistration(r)
		if err != nil {
			return nil, err
		}
		out = append(out, reg)
		if _, err := s.db.Exec(
			"DELETE FROM registrations WHERE user_id = ? AND device_token = ?",
			r.userID, r.deviceToken); err != nil {
			return nil, fmt.Errorf("store: delete by user+server %s: %w", r.deviceToken, err)
		}
	}
	return out, nil
}

// GetByDeviceToken returns the registration for a device token, or nil.
func (s *Store) GetByDeviceToken(deviceToken string) (*Registration, error) {
	row := s.db.QueryRow(selectRowSQL+"WHERE device_token = ?", deviceToken)
	var r regRow
	if err := row.Scan(&r.userID, &r.serverURL, &r.bearerToken,
		&r.deviceToken, &r.platform, &r.registered, &r.expires); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("store: get by device token: %w", err)
	}
	return s.rowToRegistration(r)
}

// ListByUser returns all registrations for a user.
func (s *Store) ListByUser(userID string) ([]*Registration, error) {
	rows, err := s.db.Query(selectRowSQL+"WHERE user_id = ?", userID)
	if err != nil {
		return nil, fmt.Errorf("store: list by user: %w", err)
	}
	defer rows.Close()
	var out []*Registration
	for rows.Next() {
		var r regRow
		if err := rows.Scan(&r.userID, &r.serverURL, &r.bearerToken,
			&r.deviceToken, &r.platform, &r.registered, &r.expires); err != nil {
			return nil, fmt.Errorf("store: scan by user: %w", err)
		}
		reg, err := s.rowToRegistration(r)
		if err != nil {
			return nil, err
		}
		out = append(out, reg)
	}
	return out, rows.Err()
}

// All returns a snapshot of every registration (for shutdown cleanup and
// auth-failure cleanup).
func (s *Store) All() ([]*Registration, error) {
	rows, err := s.db.Query(selectRowSQL)
	if err != nil {
		return nil, fmt.Errorf("store: select all: %w", err)
	}
	defer rows.Close()
	var out []*Registration
	for rows.Next() {
		var r regRow
		if err := rows.Scan(&r.userID, &r.serverURL, &r.bearerToken,
			&r.deviceToken, &r.platform, &r.registered, &r.expires); err != nil {
			return nil, fmt.Errorf("store: scan all: %w", err)
		}
		reg, err := s.rowToRegistration(r)
		if err != nil {
			return nil, err
		}
		out = append(out, reg)
	}
	return out, rows.Err()
}

// Len returns the number of registrations.
func (s *Store) Len() (int, error) {
	var n int
	if err := s.db.QueryRow("SELECT COUNT(*) FROM registrations").Scan(&n); err != nil {
		return 0, fmt.Errorf("store: count: %w", err)
	}
	return n, nil
}

// --- at-rest token encryption (AES-256-GCM) ---

// encrypt wraps the plaintext token for storage. With no key configured it
// returns the token unchanged (dev plaintext).
func (s *Store) encrypt(plaintext string) (string, error) {
	if s.key == nil {
		return plaintext, nil
	}
	block, err := aes.NewCipher(s.key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	iv := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(iv); err != nil {
		return "", err
	}
	sealed := gcm.Seal(iv, iv, []byte(plaintext), nil)
	return encPrefix + base64.StdEncoding.EncodeToString(sealed), nil
}

// decrypt unwraps a stored token. Plaintext values (dev DB or pre-encryption
// rows) pass through unchanged; a configured key rejects unencrypted rows so
// a misconfiguration is loud rather than silently storing plaintext.
func (s *Store) decrypt(stored string) (string, error) {
	if !strings.HasPrefix(stored, encPrefix) {
		if s.key != nil {
			return "", errors.New("row is plaintext but a db key is configured")
		}
		return stored, nil
	}
	if s.key == nil {
		return "", errors.New("row is encrypted but no db key is configured")
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(stored, encPrefix))
	if err != nil {
		return "", fmt.Errorf("decode: %w", err)
	}
	block, err := aes.NewCipher(s.key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	if len(raw) < gcm.NonceSize() {
		return "", errors.New("ciphertext too short")
	}
	iv, ct := raw[:gcm.NonceSize()], raw[gcm.NonceSize():]
	pt, err := gcm.Open(nil, iv, ct, nil)
	if err != nil {
		return "", fmt.Errorf("decrypt: %w", err)
	}
	return string(pt), nil
}
