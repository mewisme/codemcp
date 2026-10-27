package tools

import (
	"context"
	"errors"
	"fmt"
)

func rulesBootstrapNegotiated(ctx context.Context) bool {
	snapshot, ok := EffectiveToolSnapshotFromContext(ctx)
	if !ok {
		return false
	}
	loaded, acknowledged := false, false
	for _, schema := range snapshot.Schemas {
		switch schema.Name {
		case loadRulesToolName:
			loaded = true
		case ackRulesToolName:
			acknowledged = true
		}
	}
	return loaded && acknowledged
}

func (r *Runtime) rulesNegotiationPreflight(ctx context.Context, name, workspaceID string, args map[string]any) error {
	if !rulesBootstrapNegotiated(ctx) {
		return nil
	}
	exempt := rulesBootstrapExempt(name, r.Registry, args)
	if r.RulesBootstrap == nil || r.Workspaces == nil {
		if exempt {
			return nil
		}
		return errors.New("negotiated rules bootstrap unavailable: cannot authorize workspace mutation")
	}
	if r.RulesBootstrap.identity(ctx) == "" {
		if exempt {
			return nil
		}
		return errors.New("negotiated rules bootstrap requires a trusted session identity")
	}
	item, err := r.Workspaces.Get(workspaceID)
	if err != nil {
		return fmt.Errorf("negotiated rules workspace verification: %w", err)
	}
	projectRoot := r.RulesBootstrap.projectRoot(ctx, workspaceID, item.Path)
	return r.RulesBootstrap.activate(ctx, workspaceID, item.Path, projectRoot, true)
}
