package tools

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	plandoc "go.mewis.me/codemcp/internal/plan"
	workspacestate "go.mewis.me/codemcp/internal/workspace/state"
)

const maxInterruptHandoffBytes = 4096

type durableInterruptHandoff struct {
	Version         int
	WorkspaceID     string
	WorktreeID      string
	Name            string
	PhaseID         string
	CompletedPhases int
	ContentID       string
	NextTaskID      string
	SourceHead      string
	UrgentPlan      string
	ReceiptID       string
}

func (r *Runtime) interruptionHandoffPath(workspace, worktree, name string) (string, error) {
	if r == nil || r.Workspaces == nil {
		return "", errors.New("workspace handoff store is unavailable")
	}
	if err := plandoc.ValidateWorktreeID(worktree); err != nil {
		return "", err
	}
	if err := plandoc.ValidateName(name); err != nil {
		return "", err
	}
	item, err := r.Workspaces.Get(workspace)
	if err != nil {
		return "", err
	}
	directory := filepath.Join(workspacestate.New(item.Path).Root(), "plan-interruption-handoffs")
	digest := sha256.Sum256([]byte(worktree + "\x00" + name))
	return filepath.Join(directory, hex.EncodeToString(digest[:])+".json"), nil
}

func (r *Runtime) persistInterruptionHandoff(binding plandoc.ExecutionBinding, record PlanInterruptReceipt) error {
	path, err := r.interruptionHandoffPath(binding.WorkspaceID, binding.WorktreeID, binding.PlanName)
	if err != nil {
		return err
	}
	directory := filepath.Dir(path)
	if err := os.MkdirAll(directory, 0700); err != nil {
		return err
	}
	info, err := os.Lstat(directory)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("unsafe cooperative handoff state directory")
	}
	data, err := json.Marshal(durableInterruptHandoff{
		Version: 1, WorkspaceID: binding.WorkspaceID, WorktreeID: binding.WorktreeID,
		Name: binding.PlanName, PhaseID: binding.Phase.ID, CompletedPhases: binding.CompletedPhases,
		ContentID: record.ExpectedContentID, NextTaskID: record.NextTaskID, SourceHead: record.SourceHead,
		UrgentPlan: record.UrgentPlan, ReceiptID: record.ID,
	})
	if err != nil {
		return err
	}
	if len(data) > maxInterruptHandoffBytes {
		return errors.New("cooperative handoff receipt exceeds byte cap")
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return fmt.Errorf("cannot acquire exclusive durable interruption receipt: %w", err)
	}
	_, writeErr := file.Write(data)
	if writeErr == nil {
		writeErr = file.Sync()
	}
	closeErr := file.Close()
	return errors.Join(writeErr, closeErr)
}

func (r *Runtime) loadInterruptionHandoff(binding plandoc.ExecutionBinding) (*deferredPlan, error) {
	path, err := r.interruptionHandoffPath(binding.WorkspaceID, binding.WorktreeID, binding.PlanName)
	if err != nil {
		return nil, err
	}
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > maxInterruptHandoffBytes || info.Size() < 2 {
		return nil, errors.New("invalid or unsafe durable interruption receipt")
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxInterruptHandoffBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxInterruptHandoffBytes {
		return nil, errors.New("interruption receipt size exceeds limit")
	}
	var receipt durableInterruptHandoff
	if err := json.Unmarshal(data, &receipt); err != nil {
		return nil, errors.New("durable interruption receipt is malformed")
	}
	if receipt.Version != 1 || receipt.WorkspaceID != binding.WorkspaceID || receipt.WorktreeID != binding.WorktreeID ||
		receipt.Name != binding.PlanName || receipt.ContentID != binding.BaselineContentID ||
		receipt.CompletedPhases != binding.CompletedPhases || receipt.PhaseID != binding.Phase.ID ||
		receipt.SourceHead == "" || receipt.NextTaskID == "" || len(receipt.ReceiptID) != 32 {
		return nil, errors.New("durable interruption receipt differs from canonical checkpoint; operator reconciliation required")
	}
	return &deferredPlan{binding: binding, urgent: receipt.UrgentPlan, sourceHead: receipt.SourceHead, cooperative: true}, nil
}

func (r *Runtime) clearInterruptionHandoff(binding plandoc.ExecutionBinding) {
	path, err := r.interruptionHandoffPath(binding.WorkspaceID, binding.WorktreeID, binding.PlanName)
	if err == nil {
		_ = os.Remove(path)
	}
}
