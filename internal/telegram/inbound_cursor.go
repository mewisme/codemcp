package telegram

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"go.mewis.me/codemcp/internal/oslock"
	"go.mewis.me/codemcp/internal/state"
)

const (
	inboundCursorFile        = "state/telegram-inbound-cursors.json"
	inboundCursorVersion     = 1
	maxInboundCursorEntries  = 8
	maxInboundCursorFileSize = 32 << 10
)

type inboundCursorEntry struct {
	BotID       int64     `json:"bot_id"`
	TokenHash   string    `json:"token_hash"`
	NextOffset  int64     `json:"next_offset"`
	LastUpdated time.Time `json:"last_updated"`
}

type inboundCursorFileData struct {
	Version int                  `json:"version"`
	Entries []inboundCursorEntry `json:"entries"`
}

type inboundCursorStore struct {
	path string
	key  string
	bot  int64
}

func newInboundCursorStore(root, token string, botID int64) *inboundCursorStore {
	if strings.TrimSpace(root) == "" {
		root = "."
	}
	sum := sha256.Sum256([]byte(token))
	return &inboundCursorStore{
		path: filepath.Join(root, filepath.FromSlash(inboundCursorFile)),
		key:  hex.EncodeToString(sum[:]), bot: botID,
	}
}

func (store *inboundCursorStore) readLocked() (inboundCursorFileData, error) {
	content := inboundCursorFileData{Version: inboundCursorVersion}
	info, err := os.Lstat(store.path)
	if errors.Is(err, os.ErrNotExist) {
		return content, nil
	}
	if err != nil {
		return content, err
	}
	if !info.Mode().IsRegular() || info.Size() > maxInboundCursorFileSize {
		return content, errors.New("telegram inbound cursor store is invalid or too large")
	}
	data, err := os.ReadFile(store.path)
	if err != nil {
		return content, err
	}
	if err := json.Unmarshal(data, &content); err != nil {
		return content, fmt.Errorf("decode telegram inbound cursor: %w", err)
	}
	if content.Version != inboundCursorVersion || len(content.Entries) > maxInboundCursorEntries {
		return content, errors.New("unsupported or oversized telegram inbound cursor state")
	}
	for _, entry := range content.Entries {
		if entry.BotID <= 0 || len(entry.TokenHash) != sha256.Size*2 || entry.NextOffset < 0 {
			return content, errors.New("invalid telegram inbound cursor entry")
		}
	}
	return content, nil
}

func (store *inboundCursorStore) withExclusiveLock(fn func() (int64, error)) (int64, error) {
	if err := os.MkdirAll(filepath.Dir(store.path), 0o700); err != nil {
		return 0, err
	}
	lock, err := oslock.Acquire(store.path+".lock", oslock.Exclusive)
	if err != nil {
		return 0, err
	}
	defer lock.Release()
	return fn()
}

func (store *inboundCursorStore) Load() (int64, error) {
	if store == nil || store.bot <= 0 {
		return 0, errors.New("telegram inbound cursor identity is unavailable")
	}
	return store.withExclusiveLock(func() (int64, error) {
		content, err := store.readLocked()
		if err != nil {
			return 0, err
		}
		for _, entry := range content.Entries {
			if entry.BotID == store.bot && entry.TokenHash == store.key {
				return entry.NextOffset, nil
			}
		}
		return 0, nil
	})
}

// Commit persists the fully handled watermark before a later getUpdates call
// can acknowledge it remotely. Entries are scoped by bot identity and a
// one-way token fingerprint. Replays only move the watermark forward.
func (store *inboundCursorStore) Commit(next int64) (int64, error) {
	if store == nil || store.bot <= 0 || next <= 0 {
		return 0, errors.New("telegram inbound next offset is invalid")
	}
	return store.withExclusiveLock(func() (int64, error) {
		content, err := store.readLocked()
		if err != nil {
			return 0, err
		}
		for index := range content.Entries {
			entry := &content.Entries[index]
			if entry.BotID == store.bot && entry.TokenHash == store.key {
				if next <= entry.NextOffset {
					return entry.NextOffset, nil
				}
				entry.NextOffset = next
				entry.LastUpdated = time.Now().UTC()
				return next, store.writeLocked(content)
			}
		}
		if len(content.Entries) == maxInboundCursorEntries {
			oldest := 0
			for index := 1; index < len(content.Entries); index++ {
				if content.Entries[index].LastUpdated.Before(content.Entries[oldest].LastUpdated) {
					oldest = index
				}
			}
			content.Entries = append(content.Entries[:oldest], content.Entries[oldest+1:]...)
		}
		content.Entries = append(content.Entries, inboundCursorEntry{
			BotID: store.bot, TokenHash: store.key,
			NextOffset: next, LastUpdated: time.Now().UTC(),
		})
		return next, store.writeLocked(content)
	})
}

func (store *inboundCursorStore) writeLocked(content inboundCursorFileData) error {
	data, err := json.Marshal(content)
	if err != nil {
		return err
	}
	if len(data) > maxInboundCursorFileSize {
		return errors.New("telegram inbound cursor store exceeds size limit")
	}
	return state.WriteFileAtomic(store.path, append(data, '\n'), 0o600)
}
