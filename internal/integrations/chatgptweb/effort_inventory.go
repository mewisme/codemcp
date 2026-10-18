package chatgptweb

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"time"

	"go.mewis.me/codemcp/internal/integrations/browser"
)

type EffortInventory struct {
	Mode      string    `json:"mode"`
	Levels    []int     `json:"levels,omitempty"`
	CheckedAt time.Time `json:"checked_at"`
}

func (inventory EffortInventory) Valid() bool {
	if inventory.CheckedAt.IsZero() {
		return false
	}
	switch inventory.Mode {
	case "think":
		return len(inventory.Levels) == 0
	case "slider":
		if len(inventory.Levels) < 1 || len(inventory.Levels) > 63 {
			return false
		}
		for index, level := range inventory.Levels {
			if level != index+2 {
				return false
			}
		}
		return true
	default:
		return false
	}
}

func (inventory EffortInventory) SameLevels(other EffortInventory) bool {
	return inventory.Mode == other.Mode && reflect.DeepEqual(inventory.Levels, other.Levels)
}

type EffortInventoryStore struct {
	mu   sync.Mutex
	root func() string
	data EffortInventory
	key  string
}

func NewEffortInventoryStore(root func() string) *EffortInventoryStore {
	return &EffortInventoryStore{root: root}
}

func (store *EffortInventoryStore) path() (string, error) {
	if store == nil || store.root == nil || strings.TrimSpace(store.root()) == "" {
		return "", errors.New("ChatGPT Web effort state root unavailable")
	}
	return filepath.Join(store.root(), "browser", "chatgpt-effort-levels.json"), nil
}

func (store *EffortInventoryStore) Load(key string) (EffortInventory, bool) {
	if store == nil || key == "" {
		return EffortInventory{}, false
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	if store.key == key && store.data.Valid() {
		return store.data, true
	}
	path, err := store.path()
	if err != nil {
		return EffortInventory{}, false
	}
	bytes, err := os.ReadFile(path)
	if err != nil || len(bytes) > 4096 {
		return EffortInventory{}, false
	}
	var saved struct {
		Version int             `json:"version"`
		Key     string          `json:"key"`
		Effort  EffortInventory `json:"effort"`
	}
	if json.Unmarshal(bytes, &saved) != nil || saved.Version != 1 || saved.Key != key || !saved.Effort.Valid() {
		return EffortInventory{}, false
	}
	store.key, store.data = key, saved.Effort
	return saved.Effort, true
}

func (store *EffortInventoryStore) Save(key string, inventory EffortInventory) error {
	if key == "" || !inventory.Valid() {
		return errors.New("invalid ChatGPT Web effort inventory")
	}
	path, err := store.path()
	if err != nil {
		return err
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	bytes, err := json.Marshal(struct {
		Version int             `json:"version"`
		Key     string          `json:"key"`
		Effort  EffortInventory `json:"effort"`
	}{1, key, inventory})
	if err != nil {
		return err
	}
	file, err := os.CreateTemp(filepath.Dir(path), ".chatgpt-effort-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	if err := file.Chmod(0600); err != nil {
		_ = file.Close()
		return err
	}
	if _, err := file.Write(bytes); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	if err := os.Rename(file.Name(), path); err != nil {
		return fmt.Errorf("persist ChatGPT Web effort inventory: %w", err)
	}
	store.key, store.data = key, inventory
	return nil
}

func (store *EffortInventoryStore) Clear() error {
	if store == nil {
		return nil
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	store.key, store.data = "", EffortInventory{}
	path, err := store.path()
	if err != nil {
		return err
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func ProbeEffortInventory(ctx context.Context, tab browser.BrowserTab) (EffortInventory, error) {
	if err := tab.Navigate(ctx, TemporaryChatURL); err != nil {
		return EffortInventory{}, err
	}
	return ProbeEffortCurrentPage(ctx, tab)
}

func ProbeEffortCurrentPage(ctx context.Context, tab browser.BrowserTab) (EffortInventory, error) {
	var capabilities controlCapabilities
	var err error
	for {
		capabilities, err = inspectControlCapabilities(ctx, tab)
		if err == nil && capabilities.Origin == "https://chatgpt.com" && capabilities.ComposerCount == 1 &&
			(capabilities.ModelControlCount == 1 || capabilities.ThinkControlCount == 1) {
			break
		}
		if ctx.Err() != nil {
			return EffortInventory{}, ctx.Err()
		}
		select {
		case <-ctx.Done():
			return EffortInventory{}, ctx.Err()
		case <-time.After(150 * time.Millisecond):
		}
	}
	if capabilities.ThinkControlCount == 1 && capabilities.SliderCount == 0 {
		return EffortInventory{Mode: "think", CheckedAt: time.Now().UTC()}, nil
	}
	if capabilities.ModelControlCount != 1 || capabilities.ModelMenuCount > 1 || capabilities.SliderCount > 1 {
		return EffortInventory{}, errors.New("ChatGPT Web effort controls ambiguous")
	}
	inspected, err := inspectPaidSlider(ctx, tab)
	if err != nil || !inspected.Available {
		return EffortInventory{}, errors.New("ChatGPT Web slider unavailable")
	}
	ticks, ok := sliderTicks(inspected.Minimum, inspected.Maximum, inspected.Step)
	if !ok {
		return EffortInventory{}, errors.New("ChatGPT Web slider scale unsupported")
	}
	levels := make([]int, len(ticks)-1)
	for i := range levels {
		levels[i] = i + 2
	}
	return EffortInventory{Mode: "slider", Levels: levels, CheckedAt: time.Now().UTC()}, nil
}
