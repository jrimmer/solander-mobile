package store

import (
	"sync"
	"time"
)

// Store holds push registrations in memory (v1). Registrations are lost on
// restart — acceptable for dev; the app re-registers on launch. SQLite
// persistence is the documented follow-up.
//
// v1 scope (per plan review): ONE registration per (user, device). When the
// app's active server changes it unregisters the previous server's
// registration before registering the new one (cross-server aggregation is
// deferred).
type Store struct {
	mu    sync.RWMutex
	byKey map[string]*Registration
}

func New() *Store {
	return &Store{byKey: make(map[string]*Registration)}
}

// Upsert adds or replaces the registration for a (user, device) key. The
// same device token re-registered (token refresh, server change) updates in
// place rather than duplicating. Each upsert extends the TTL.
func (s *Store) Upsert(reg *Registration) *Registration {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := now()
	reg.RegisteredAt = now
	reg.ExpiresAt = now.Add(RegistrationTTL)
	s.byKey[reg.Key()] = reg
	return reg
}

// RemoveExpired deletes registrations past their TTL and returns the removed
// entries so the caller can close their WS sessions.
func (s *Store) RemoveExpired(now time.Time) []*Registration {
	s.mu.Lock()
	defer s.mu.Unlock()
	var removed []*Registration
	for key, reg := range s.byKey {
		if reg.Expired(now) {
			delete(s.byKey, key)
			removed = append(removed, reg)
		}
	}
	return removed
}

// RemoveByDeviceToken removes a registration by device token and returns
// whether one was removed.
func (s *Store) RemoveByDeviceToken(deviceToken string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for key, reg := range s.byKey {
		if reg.DeviceToken == deviceToken {
			delete(s.byKey, key)
			return true
		}
	}
	return false
}

// GetByDeviceToken returns the registration for a device token, or nil.
func (s *Store) GetByDeviceToken(deviceToken string) *Registration {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, reg := range s.byKey {
		if reg.DeviceToken == deviceToken {
			return reg
		}
	}
	return nil
}

// ListByUser returns all registrations for a user (usually one in v1).
func (s *Store) ListByUser(userID string) []*Registration {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]*Registration, 0, 1)
	for _, reg := range s.byKey {
		if reg.UserID == userID {
			out = append(out, reg)
		}
	}
	return out
}

// All returns a snapshot of every registration (for shutdown cleanup).
func (s *Store) All() []*Registration {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]*Registration, 0, len(s.byKey))
	for _, reg := range s.byKey {
		out = append(out, reg)
	}
	return out
}

// Len returns the number of registrations.
func (s *Store) Len() int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return len(s.byKey)
}

// now is a variable so tests can stub time if needed.
var now = func() time.Time { return time.Now().UTC() }
