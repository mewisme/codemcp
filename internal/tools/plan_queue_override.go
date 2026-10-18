package tools

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"go.mewis.me/codemcp/internal/instructioncontext"
	"go.mewis.me/codemcp/internal/projectcontext"
)

type PlanOverrideAuthorization func(context.Context, string, string, string) (string, error)

type PlanQueueOverrideReceipt struct {
	ID               string    `json:"id"`
	WorkspaceID      string    `json:"workspace_id"`
	WorktreeID       string    `json:"worktree_id"`
	Name             string    `json:"name"`
	Actor            string    `json:"actor"`
	Rationale        string    `json:"rationale"`
	TargetContentID  string    `json:"target_content_id"`
	QueueFingerprint string    `json:"queue_fingerprint"`
	ExpiresAt        time.Time `json:"expires_at"`
	AdmissionGranted bool      `json:"admission_granted"`
}

type planOverrideStore struct {
	mu    sync.Mutex
	items map[string]PlanQueueOverrideReceipt
}

func (store *planOverrideStore) record(value PlanQueueOverrideReceipt) {
	store.mu.Lock()
	defer store.mu.Unlock()
	if store.items == nil {
		store.items = make(map[string]PlanQueueOverrideReceipt)
	}
	for key, existing := range store.items {
		if !existing.ExpiresAt.After(time.Now()) || existing.WorkspaceID == value.WorkspaceID &&
			existing.WorktreeID == value.WorktreeID && existing.Name == value.Name {
			delete(store.items, key)
		}
	}
	store.items[value.ID] = value
}

func queueSnapshotFingerprint(preview projectcontext.PlanQueuePreview) string {
	data, _ := json.Marshal(struct {
		WorktreeID     string
		Candidates     []projectcontext.PlanQueueCandidate
		ActiveBindings []projectcontext.PlanQueueLease
	}{preview.WorktreeID, preview.Candidates, preview.ActiveBindings})
	digest := sha256.Sum256(data)
	return "sha256:" + hex.EncodeToString(digest[:])
}

func (runtime *Runtime) createQueueOverride(ctx context.Context, workspaceID, worktreeID, name, expectedID, rationale string, expires time.Time, preview projectcontext.PlanQueuePreview) (PlanQueueOverrideReceipt, error) {
	if runtime == nil || runtime.PlanOverrideAuthorization == nil {
		return PlanQueueOverrideReceipt{}, errors.New("trusted operator authorization for queue override is unavailable")
	}
	if planExecutionSessionKey(ctx) == "" {
		return PlanQueueOverrideReceipt{}, errors.New("queue override requires trusted session identity")
	}
	if len([]rune(rationale)) < 12 || len([]rune(rationale)) > 240 || strings.TrimSpace(rationale) != rationale {
		return PlanQueueOverrideReceipt{}, errors.New("queue override rationale must contain 12-240 trimmed characters")
	}
	now := time.Now()
	if !expires.After(now) || expires.After(now.Add(time.Hour)) {
		return PlanQueueOverrideReceipt{}, errors.New("queue override expiration must be in the future and within one hour")
	}
	if !preview.ScanComplete || !preview.AdmissionAllowed || preview.Recommended == "" {
		return PlanQueueOverrideReceipt{}, errors.New("queue override cannot bypass incomplete discovery, active lease or missing eligible candidate")
	}
	var candidate *projectcontext.PlanQueueCandidate
	for index := range preview.Candidates {
		if preview.Candidates[index].Name == name {
			candidate = &preview.Candidates[index]
			break
		}
	}
	if candidate == nil || !candidate.Eligible || candidate.ActiveBinding || candidate.ContentID != expectedID {
		return PlanQueueOverrideReceipt{}, errors.New("queue override target must be eligible at its current canonical revision")
	}
	if name == preview.Recommended {
		return PlanQueueOverrideReceipt{}, errors.New("target already has highest eligible priority; no override required")
	}
	actor, err := runtime.PlanOverrideAuthorization(ctx, workspaceID, worktreeID, name)
	if err != nil || strings.TrimSpace(actor) == "" || len(actor) > 128 {
		return PlanQueueOverrideReceipt{}, fmt.Errorf("queue override operator authorization rejected: %w", errors.Join(err, errors.New("trusted actor required")))
	}
	nonce := make([]byte, 16)
	if _, err = rand.Read(nonce); err != nil {
		return PlanQueueOverrideReceipt{}, err
	}
	receipt := PlanQueueOverrideReceipt{
		ID: hex.EncodeToString(nonce), WorkspaceID: workspaceID, WorktreeID: worktreeID,
		Name: name, Actor: actor, Rationale: rationale, TargetContentID: expectedID,
		QueueFingerprint: queueSnapshotFingerprint(preview), ExpiresAt: expires.UTC(),
		AdmissionGranted: false,
	}
	runtime.planOverrides.record(receipt)
	if runtime.InstructionChanges != nil {
		runtime.InstructionChanges.Publish(instructioncontext.Change{
			Kind: "plan", Scope: "workspace", WorkspaceID: workspaceID, Name: name,
			Operation: "queue_override_authorized", WorktreeID: worktreeID, Actor: actor,
			Rationale: rationale, TargetContentID: expectedID, ExpiresAt: expires.UTC().Format(time.RFC3339),
		})
	}
	return receipt, nil
}
