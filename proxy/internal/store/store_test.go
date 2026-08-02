package store

import (
	"bytes"
	"testing"
	"time"
)

func testReg(userID, device, server string) *Registration {
	return &Registration{
		UserID:            userID,
		ServerURL:         server,
		ChattoBearerToken: "bearer-" + device,
		DeviceToken:       device,
		Platform:          "fcm",
	}
}

func openMem(t *testing.T, key []byte) *Store {
	t.Helper()
	s, err := Open(":memory:", key)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s
}

func mustLen(t *testing.T, s *Store, want int) {
	t.Helper()
	n, err := s.Len()
	if err != nil {
		t.Fatalf("len: %v", err)
	}
	if n != want {
		t.Fatalf("len = %d, want %d", n, want)
	}
}

func TestUpsertAndGet(t *testing.T) {
	s := openMem(t, nil)
	reg := testReg("u1", "d1", "https://chat.example.com")
	if err := s.Upsert(reg); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	mustLen(t, s, 1)

	got, err := s.GetByDeviceToken("d1")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got == nil {
		t.Fatal("expected registration")
	}
	if got.UserID != "u1" || got.ChattoBearerToken != "bearer-d1" || got.ServerURL != "https://chat.example.com" {
		t.Fatalf("mismatch: %+v", got)
	}
	if got.ExpiresAt.IsZero() || !got.ExpiresAt.After(got.RegisteredAt) {
		t.Fatalf("TTL not set: %+v", got)
	}
	if !got.RegisteredAt.Equal(reg.RegisteredAt.Truncate(time.Second)) {
		t.Fatalf("registeredAt not extended: %v vs %v", got.RegisteredAt, reg.RegisteredAt)
	}
}

func TestUpsertUpdatesInPlace(t *testing.T) {
	s := openMem(t, nil)
	reg := testReg("u1", "d1", "https://chat.example.com")
	if err := s.Upsert(reg); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	reg2 := testReg("u1", "d1", "https://other.example.com")
	reg2.ChattoBearerToken = "bearer-rotated"
	if err := s.Upsert(reg2); err != nil {
		t.Fatalf("upsert 2: %v", err)
	}
	mustLen(t, s, 1)
	got, _ := s.GetByDeviceToken("d1")
	if got.ServerURL != "https://other.example.com" || got.ChattoBearerToken != "bearer-rotated" {
		t.Fatalf("not updated: %+v", got)
	}
}

func TestRemoveExpired(t *testing.T) {
	s := openMem(t, nil)
	reg := testReg("u1", "d1", "https://chat.example.com")
	if err := s.Upsert(reg); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	mustLen(t, s, 1)

	// Nothing expired yet (TTL 14 days).
	expired, err := s.RemoveExpired(time.Now())
	if err != nil {
		t.Fatalf("remove expired: %v", err)
	}
	if len(expired) != 0 {
		t.Fatalf("expected 0 expired, got %d", len(expired))
	}
	mustLen(t, s, 1)

	// Force expiry.
	now := time.Now().Add(RegistrationTTL + time.Hour)
	expired, err = s.RemoveExpired(now)
	if err != nil {
		t.Fatalf("remove expired: %v", err)
	}
	if len(expired) != 1 || expired[0].DeviceToken != "d1" {
		t.Fatalf("expected d1 expired, got %+v", expired)
	}
	mustLen(t, s, 0)
}

func TestRemoveByDeviceToken(t *testing.T) {
	s := openMem(t, nil)
	_ = s.Upsert(testReg("u1", "d1", "https://chat.example.com"))
	ok, err := s.RemoveByDeviceToken("d1")
	if err != nil || !ok {
		t.Fatalf("remove: ok=%v err=%v", ok, err)
	}
	ok, _ = s.RemoveByDeviceToken("d1")
	if ok {
		t.Fatal("second remove should be false")
	}
	mustLen(t, s, 0)
}

func TestRemoveByUserServer(t *testing.T) {
	s := openMem(t, nil)
	_ = s.Upsert(testReg("u1", "d1", "https://chat.example.com"))
	_ = s.Upsert(testReg("u1", "d2", "https://chat.example.com"))
	_ = s.Upsert(testReg("u1", "d3", "https://other.example.com"))
	_ = s.Upsert(testReg("u2", "d4", "https://chat.example.com"))
	mustLen(t, s, 4)

	removed, err := s.RemoveByUserServer("u1", "https://chat.example.com")
	if err != nil {
		t.Fatalf("remove by user+server: %v", err)
	}
	if len(removed) != 2 {
		t.Fatalf("expected 2 removed, got %d", len(removed))
	}
	mustLen(t, s, 2) // d3 and d4 remain
}

func TestListByUserAndAll(t *testing.T) {
	s := openMem(t, nil)
	_ = s.Upsert(testReg("u1", "d1", "https://chat.example.com"))
	_ = s.Upsert(testReg("u1", "d2", "https://chat.example.com"))
	_ = s.Upsert(testReg("u2", "d3", "https://chat.example.com"))

	regs, err := s.ListByUser("u1")
	if err != nil {
		t.Fatalf("list by user: %v", err)
	}
	if len(regs) != 2 {
		t.Fatalf("expected 2 for u1, got %d", len(regs))
	}

	all, err := s.All()
	if err != nil {
		t.Fatalf("all: %v", err)
	}
	if len(all) != 3 {
		t.Fatalf("expected 3 total, got %d", len(all))
	}
}

func TestPersistenceAcrossReopen(t *testing.T) {
	// A file-backed store survives close/reopen (the whole point of SQLite).
	path := t.TempDir() + "/test.db"
	s, err := Open(path, nil)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	if err := s.Upsert(testReg("u1", "d1", "https://chat.example.com")); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if err := s.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}

	s2, err := Open(path, nil)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer s2.Close()
	got, err := s2.GetByDeviceToken("d1")
	if err != nil || got == nil {
		t.Fatalf("reopen get: %v (%v)", got, err)
	}
	if got.ChattoBearerToken != "bearer-d1" {
		t.Fatalf("token mismatch after reopen: %+v", got)
	}
}

func TestEncryptionAtRest(t *testing.T) {
	key := bytes.Repeat([]byte{0x42}, 32) // AES-256 key
	s := openMem(t, key)
	reg := testReg("u1", "d1", "https://chat.example.com")
	if err := s.Upsert(reg); err != nil {
		t.Fatalf("upsert: %v", err)
	}

	// In-memory DB, so "at rest" means the stored string. Directly inspect
	// the row to prove the token is not stored in plaintext.
	var stored string
	if err := s.db.QueryRow("SELECT chatto_bearer_token FROM registrations WHERE device_token = 'd1'").Scan(&stored); err != nil {
		t.Fatalf("query stored: %v", err)
	}
	if stored == "bearer-d1" || len(stored) < len(encPrefix) {
		t.Fatalf("token not encrypted at rest: %q", stored)
	}

	// Read path decrypts back to the original.
	got, err := s.GetByDeviceToken("d1")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.ChattoBearerToken != "bearer-d1" {
		t.Fatalf("decrypt mismatch: %q", got.ChattoBearerToken)
	}
}

func TestEncryptionKeyMismatchIsLoud(t *testing.T) {
	// Writing with a key, reading without (or vice versa) must error, not
	// silently return garbage or plaintext.
	path := t.TempDir() + "/enc.db"
	key := bytes.Repeat([]byte{0x11}, 32)
	s, err := Open(path, key)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	if err := s.Upsert(testReg("u1", "d1", "https://chat.example.com")); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	_ = s.Close()

	s2, err := Open(path, nil)
	if err != nil {
		t.Fatalf("reopen without key: %v", err)
	}
	defer s2.Close()
	_, err = s2.GetByDeviceToken("d1")
	if err == nil {
		t.Fatal("expected error reading encrypted row without key")
	}

	s3, err := Open(path, bytes.Repeat([]byte{0x22}, 32))
	if err != nil {
		t.Fatalf("reopen with wrong key: %v", err)
	}
	defer s3.Close()
	_, err = s3.GetByDeviceToken("d1")
	if err == nil {
		t.Fatal("expected error with wrong key")
	}
}
