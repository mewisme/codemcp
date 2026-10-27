package tools

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/skills"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestSkillCacheToolsRegisterCatalogAndVersionCheckedLoads(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	root := t.TempDir()
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, ".cm", "skills", "revisioned")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	body := "---\nname: revisioned\ndescription: revision testing\n---\n" + strings.Repeat("x", 160)
	if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	registry := NewRegistry()
	registerSkillCacheTools(registry, manager)
	if schemas := registry.ListSchemas(); len(schemas) != 2 || schemas[0].Name != "load_skill_revision" || schemas[1].Name != "skill_catalog" {
		t.Fatalf("unexpected Skill tools: %#v", schemas)
	}
	request := map[string]any{"workspace_id": item.ID}
	result, err := registry.Call(context.Background(), "skill_catalog", request)
	if err != nil {
		t.Fatal(err)
	}
	var catalog skills.CatalogManifest
	data, err := json.Marshal(result.StructuredContent)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &catalog); err != nil {
		t.Fatal(err)
	}
	if catalog.Count != 4 || catalog.Skills[0].Name != "revisioned" || catalog.Skills[0].Revision == "" {
		t.Fatalf("unexpected catalog: %#v", catalog)
	}
	request = map[string]any{"workspace_id": item.ID, "name": "revisioned", "max_bytes": 64}
	result, err = registry.Call(context.Background(), "load_skill_revision", request)
	if err != nil {
		t.Fatal(err)
	}
	var first skills.RevisionLoaded
	data, err = json.Marshal(result.StructuredContent)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &first); err != nil {
		t.Fatal(err)
	}
	if !first.Truncated || first.NextOffset == nil || first.Revision != catalog.Skills[0].Revision {
		t.Fatalf("initial load: %#v", first)
	}
	result, err = registry.Call(context.Background(), "load_skill_revision", map[string]any{
		"workspace_id": item.ID, "name": "revisioned", "offset": *first.NextOffset, "max_bytes": 500000, "expected_revision": first.Revision,
	})
	if err != nil {
		t.Fatal(err)
	}
	var rest skills.RevisionLoaded
	data, err = json.Marshal(result.StructuredContent)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &rest); err != nil {
		t.Fatal(err)
	}
	if first.Content+rest.Content != body || rest.NextOffset != nil {
		t.Fatalf("loaded content was not lossless: first=%#v rest=%#v", first, rest)
	}
	result, err = registry.Call(context.Background(), "load_skill_revision", map[string]any{
		"workspace_id": item.ID, "name": "revisioned", "if_changed": first.Revision,
	})
	if err != nil {
		t.Fatal(err)
	}
	var unchanged skills.RevisionLoaded
	data, err = json.Marshal(result.StructuredContent)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &unchanged); err != nil {
		t.Fatal(err)
	}
	if !unchanged.NotModified || unchanged.Content != "" || unchanged.Revision != first.Revision {
		t.Fatalf("conditional load: %#v", unchanged)
	}
}

func TestSkillCacheUsesTrustedNestedProjectAndCanonicalPrecedence(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	home := t.TempDir()
	t.Setenv("HOME", home)
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	root := t.TempDir()
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	nested := filepath.Join(root, "nested")
	writeSkill := func(base, name, content string) {
		t.Helper()
		dir := filepath.Join(base, name)
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte("---\nname: "+name+"\ndescription: test\n---\n"+content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	writeSkill(filepath.Join(root, ".cm", "skills"), "shared", "workspace native")
	writeSkill(filepath.Join(nested, ".claude", "skills"), "shared", "nested provider")
	writeSkill(filepath.Join(nested, ".claude", "skills"), "nested-only", "nested unique")
	writeSkill(filepath.Join(root, ".claude", "skills"), "root-only", "root provider")
	bootstrap := newRulesBootstrapStore(nil)
	registry := NewRegistry()
	registerSkillCacheTools(registry, manager, bootstrap)
	ctx := WithMCPSessionID(context.Background(), "nested-skill-cache")
	if err := bootstrap.activate(ctx, item.ID, root, nested, true); err != nil {
		t.Fatal(err)
	}
	request := map[string]any{"workspace_id": item.ID}
	call := func(name string, args map[string]any, dst any) {
		t.Helper()
		result, err := registry.Call(ctx, name, args)
		if err != nil {
			t.Fatal(err)
		}
		data, err := json.Marshal(result.StructuredContent)
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(data, dst); err != nil {
			t.Fatal(err)
		}
	}
	var catalog skills.CatalogManifest
	call("skill_catalog", request, &catalog)
	entries := map[string]skills.CatalogEntry{}
	for _, entry := range catalog.Skills {
		entries[entry.Name] = entry
	}
	if _, ok := entries["nested-only"]; !ok {
		t.Fatal("nested project skill missing from catalog")
	}
	if _, ok := entries["root-only"]; ok {
		t.Fatal("workspace root provider leaked into nested project catalog")
	}
	if got := entries["shared"].Path; got != filepath.Join(root, ".cm", "skills", "shared", "SKILL.md") {
		t.Fatalf("native precedence not preserved: %s", got)
	}
	for name, want := range map[string]string{"nested-only": "nested unique", "shared": "workspace native"} {
		var loaded skills.RevisionLoaded
		call("load_skill_revision", map[string]any{"workspace_id": item.ID, "name": name}, &loaded)
		if !strings.Contains(loaded.Content, want) || loaded.Revision != entries[name].Revision || loaded.Skill.Path != entries[name].Path {
			t.Fatalf("catalog/load mismatch for %s: %#v", name, loaded)
		}
	}
	other := WithMCPSessionID(context.Background(), "different-session")
	result, err := registry.Call(other, "skill_catalog", request)
	if err != nil {
		t.Fatal(err)
	}
	data, _ := json.Marshal(result.StructuredContent)
	var fallback skills.CatalogManifest
	if err := json.Unmarshal(data, &fallback); err != nil {
		t.Fatal(err)
	}
	for _, entry := range fallback.Skills {
		if entry.Name == "nested-only" {
			t.Fatal("nested project root leaked across sessions")
		}
	}
}
