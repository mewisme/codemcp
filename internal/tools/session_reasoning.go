package tools

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	managedagent "go.mewis.me/codemcp/internal/agent"
)

const (
	maxSessionReasoningJournals = 256
	sessionReasoningTTL         = 24 * time.Hour
)

// SessionReasoningEntry is an intermediate response authored by an unclaimed
// agent session. It carries no raw transport/session identifier.
type SessionReasoningEntry struct {
	Scope       string    `json:"scope"`
	Source      string    `json:"source"`
	Content     string    `json:"content"`
	Tool        string    `json:"tool,omitempty"`
	CallID      string    `json:"call_id,omitempty"`
	WorkspaceID string    `json:"workspace_id,omitempty"`
	Sequence    uint64    `json:"sequence"`
	Time        time.Time `json:"time"`
}

type SessionReasoningPage struct {
	Scope           string                  `json:"scope"`
	Entries         []SessionReasoningEntry `json:"entries"`
	LatestSequence  uint64                  `json:"latest_sequence"`
	OldestSequence  uint64                  `json:"oldest_sequence,omitempty"`
	HistoryComplete bool                    `json:"history_complete"`
	Terminal        bool                    `json:"terminal"`
}

type sessionReasoningJournal struct {
	entries  []SessionReasoningEntry
	sequence uint64
	lastSeen time.Time
	changed  chan struct{}
}

// SessionReasoningStore retains a bounded in-memory journal per trusted MCP
// session, without exposing session identifiers or contaminating agent events.
type SessionReasoningStore struct {
	mu       sync.Mutex
	journals map[string]*sessionReasoningJournal
	now      func() time.Time
}

func NewSessionReasoningStore() *SessionReasoningStore {
	return &SessionReasoningStore{journals: make(map[string]*sessionReasoningJournal), now: time.Now}
}

func (store *SessionReasoningStore) purgeLocked(now time.Time) {
	for id, journal := range store.journals {
		if now.Sub(journal.lastSeen) >= sessionReasoningTTL {
			delete(store.journals, id)
		}
	}
}

func (store *SessionReasoningStore) append(key, content string) (SessionReasoningEntry, error) {
	if strings.TrimSpace(content) == "" || !utf8.ValidString(content) || len(content) > managedagent.MaxReasoningContentBytes {
		return SessionReasoningEntry{}, fmt.Errorf("reasoning content must be valid, nonempty UTF-8 and at most %d bytes", managedagent.MaxReasoningContentBytes)
	}
	return store.appendEntry(key, SessionReasoningEntry{Source: managedagent.ReasoningSourceClaimed, Content: content})
}

func (store *SessionReasoningStore) appendToolCall(key, tool, callID, workspaceID string) {
	if key == "" || tool == "" || callID == "" || len(tool) > 128 || len(callID) > 128 || len(workspaceID) > 128 {
		return
	}
	_, _ = store.appendEntry(key, SessionReasoningEntry{Source: managedagent.ReasoningSourceToolCall, Tool: tool, CallID: callID, WorkspaceID: workspaceID})
}

func (store *SessionReasoningStore) appendEntry(key string, entry SessionReasoningEntry) (SessionReasoningEntry, error) {
	if store == nil || key == "" {
		return SessionReasoningEntry{}, errors.New("trusted agent session identity is required")
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	now := store.now().UTC()
	store.purgeLocked(now)
	journal := store.journals[key]
	if journal == nil {
		if len(store.journals) >= maxSessionReasoningJournals {
			oldestKey := ""
			var oldest time.Time
			for candidate, item := range store.journals {
				if oldestKey == "" || item.lastSeen.Before(oldest) {
					oldestKey, oldest = candidate, item.lastSeen
				}
			}
			delete(store.journals, oldestKey)
		}
		journal = &sessionReasoningJournal{changed: make(chan struct{})}
		store.journals[key] = journal
	}
	journal.sequence++
	entry.Scope = "session"
	entry.Sequence = journal.sequence
	entry.Time = now
	if len(journal.entries) >= managedagent.MaxReasoningEntries {
		copy(journal.entries, journal.entries[1:])
		journal.entries[len(journal.entries)-1] = entry
	} else {
		journal.entries = append(journal.entries, entry)
	}
	journal.lastSeen = now
	close(journal.changed)
	journal.changed = make(chan struct{})
	return entry, nil
}

func (store *SessionReasoningStore) read(ctx context.Context, key string, after uint64, timeout time.Duration) (SessionReasoningPage, error) {
	if store == nil || key == "" {
		return SessionReasoningPage{}, errors.New("trusted agent session identity is required")
	}
	if timeout < 0 || timeout > managedagent.MaxWaitDuration {
		return SessionReasoningPage{}, errors.New("invalid session reasoning wait duration")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	var timer *time.Timer
	if timeout > 0 {
		timer = time.NewTimer(timeout)
		defer timer.Stop()
	}
	for {
		if err := ctx.Err(); err != nil {
			return SessionReasoningPage{}, err
		}
		store.mu.Lock()
		now := store.now().UTC()
		store.purgeLocked(now)
		journal := store.journals[key]
		if journal == nil && timeout > 0 {
			if len(store.journals) >= maxSessionReasoningJournals {
				oldestKey := ""
				var oldest time.Time
				for candidate, item := range store.journals {
					if oldestKey == "" || item.lastSeen.Before(oldest) {
						oldestKey, oldest = candidate, item.lastSeen
					}
				}
				delete(store.journals, oldestKey)
			}
			journal = &sessionReasoningJournal{lastSeen: now, changed: make(chan struct{})}
			store.journals[key] = journal
		}
		page := SessionReasoningPage{Scope: "session", Entries: []SessionReasoningEntry{}, HistoryComplete: true, Terminal: false}
		var changed <-chan struct{}
		if journal != nil {
			journal.lastSeen = now
			page.LatestSequence = journal.sequence
			if len(journal.entries) > 0 {
				page.OldestSequence = journal.entries[0].Sequence
				page.HistoryComplete = page.OldestSequence <= 1 || after >= page.OldestSequence-1
				for _, entry := range journal.entries {
					if entry.Sequence > after {
						page.Entries = append(page.Entries, entry)
					}
				}
			}
			changed = journal.changed
		}
		store.mu.Unlock()
		if len(page.Entries) > 0 || timeout == 0 || !page.HistoryComplete || journal == nil {
			return page, nil
		}
		select {
		case <-ctx.Done():
			return SessionReasoningPage{}, ctx.Err()
		case <-timer.C:
			return store.read(ctx, key, after, 0)
		case <-changed:
		}
	}
}
