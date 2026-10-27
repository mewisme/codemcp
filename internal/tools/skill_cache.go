package tools

import (
	"context"
	"encoding/json"
	"fmt"
	"os"

	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/instructionpolicy"
	"go.mewis.me/codemcp/internal/skills"
	"go.mewis.me/codemcp/internal/workspace"
)

func registerSkillCacheTools(registry *Registry, workspaces *workspace.Manager, stores ...*rulesBootstrapStore) {
	var bootstrap *rulesBootstrapStore
	if len(stores) > 0 {
		bootstrap = stores[0]
	}
	registry.MustRegister("skill_catalog", Schema{
		Name:         "skill_catalog",
		Title:        "Skill Catalog",
		Description:  "List effective Skills with SHA256 content revisions. Catalog metadata does not activate Skill instructions.",
		InputSchema:  json.RawMessage(workspaceOnlySchema("")),
		OutputSchema: json.RawMessage(`{"type":"object","properties":{"schema":{"type":"integer"},"revision":{"type":"string"},"count":{"type":"integer"},"skills":{"type":"array","items":{"type":"object","additionalProperties":true}}},"required":["schema","revision","count","skills"],"additionalProperties":false}`),
		Annotations:  ToolAnnotations(RiskRead),
		Capability:   toolCapability(CapabilityDomainSkills),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		item, err := workspaceFromArgs(workspaces, args)
		if err != nil {
			return Result{}, err
		}
		home, _ := os.UserHomeDir()
		root, err := skillCacheProjectRoot(workspaces, bootstrap, ctx, item.ID, item.Path)
		if err != nil {
			return Result{}, err
		}
		manifest, err := skills.CatalogWithUserForWorkspace(root, item.Path, home, instructionpolicy.DefaultConfig())
		if err != nil {
			return Result{}, err
		}
		for _, skill := range manifest.Skills {
			if err := validateSkillCachePath(workspaces, item.ID, item.Path, skill.Skill); err != nil {
				return Result{}, err
			}
		}
		return JSONResult(manifest), nil
	})

	registry.MustRegister("load_skill_revision", Schema{
		Name:         "load_skill_revision",
		Title:        "Load Skill Revision",
		Description:  "Load an exact Skill with SHA256 if_changed caching. Use next_offset and expected_revision to fetch all bytes without mixing versions; never assume truncated instructions are complete.",
		InputSchema:  json.RawMessage(workspaceOnlySchema(`"name":{"type":"string","minLength":1},"max_bytes":{"type":"integer","minimum":1,"maximum":500000,"default":200000},"if_changed":{"type":"string","pattern":"^sha256:[0-9a-f]{64}$"},"offset":{"type":"integer","minimum":0},"expected_revision":{"type":"string","pattern":"^sha256:[0-9a-f]{64}$"}`)),
		OutputSchema: json.RawMessage(`{"type":"object","properties":{"skill":{"type":"object","additionalProperties":true},"revision":{"type":"string"},"bytes":{"type":"integer"},"offset":{"type":"integer"},"next_offset":{"type":"integer"},"content":{"type":"string"},"truncated":{"type":"boolean"},"not_modified":{"type":"boolean"}},"required":["skill","revision","bytes","offset","content","truncated","not_modified"],"additionalProperties":false}`),
		Annotations:  ToolAnnotations(RiskRead),
		Capability:   toolCapability(CapabilityDomainSkills),
	}, func(ctx context.Context, args map[string]any) (Result, error) {
		item, err := workspaceFromArgs(workspaces, args)
		if err != nil {
			return Result{}, err
		}
		name, err := requiredString(args, "name")
		if err != nil {
			return Result{}, err
		}
		maxBytes, err := optionalInt(args, "max_bytes", 200_000, 1, 500_000)
		if err != nil {
			return Result{}, err
		}
		offset, err := optionalInt(args, "offset", 0, 0, int(^uint(0)>>1))
		if err != nil {
			return Result{}, err
		}
		ifChanged, err := optionalString(args, "if_changed")
		if err != nil {
			return Result{}, err
		}
		expectedRevision, err := optionalString(args, "expected_revision")
		if err != nil {
			return Result{}, err
		}
		home, _ := os.UserHomeDir()
		root, err := skillCacheProjectRoot(workspaces, bootstrap, ctx, item.ID, item.Path)
		if err != nil {
			return Result{}, err
		}
		values, err := skills.DiscoverWithUserForWorkspace(root, item.Path, home, instructionpolicy.DefaultConfig())
		if err != nil {
			return Result{}, err
		}
		for _, skill := range values {
			if skill.Name == name {
				if err := validateSkillCachePath(workspaces, item.ID, item.Path, skill); err != nil {
					return Result{}, err
				}
				break
			}
		}
		loaded, err := skills.LoadRevisionChunkFromInventory(values, name, maxBytes, int64(offset), ifChanged, expectedRevision)
		if err != nil {
			return Result{}, err
		}
		return JSONResult(loaded), nil
	})
}

func skillCacheProjectRoot(workspaces *workspace.Manager, bootstrap *rulesBootstrapStore, ctx context.Context, workspaceID, workspaceRoot string) (string, error) {
	root := bootstrap.projectRoot(ctx, workspaceID, workspaceRoot)
	resolved, err := workspaces.ResolvePath(workspaceID, workspaceRoot, root, true)
	if err != nil {
		return "", fmt.Errorf("skill project root: %w", err)
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", fmt.Errorf("skill project root: %w", err)
	}
	if !info.IsDir() {
		return "", fmt.Errorf("skill project root must be a directory")
	}
	return resolved, nil
}

func validateSkillCachePath(workspaces *workspace.Manager, workspaceID, workspaceRoot string, skill skills.Skill) error {
	if skills.IsBuiltin(skill) {
		return nil
	}
	if _, err := workspaces.ResolvePath(workspaceID, workspaceRoot, skill.Path, true); err != nil && !withinDirectory(configformat.RootPath(), skill.Path) {
		return fmt.Errorf("skill path: %w", err)
	}
	return nil
}
