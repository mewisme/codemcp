package skills

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"go.mewis.me/codemcp/internal/instructionpolicy"
)

func writeRevisionSkill(t *testing.T, parent, provider, name, description, body string) Skill {
	t.Helper()
	dir := filepath.Join(parent, provider, "skills", name)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	skill := Skill{Name: name, Description: description, Source: provider, Path: filepath.Join(dir, "SKILL.md")}
	content := "---\nname: " + name + "\ndescription: " + description + "\n---\n" + body
	if err := os.WriteFile(skill.Path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return skill
}

func TestRevisionCatalogAndConditionalLoadPreserveOriginalContent(t *testing.T) {
	root := t.TempDir()
	skill := writeRevisionSkill(t, root, ".agents", "unicode", "Original", "First\r\nẤt ❤️\n"+strings.Repeat("x", 500_100))
	raw, err := os.ReadFile(skill.Path)
	if err != nil {
		t.Fatal(err)
	}
	expected := sha256.Sum256(raw)
	wantRevision := "sha256:" + hex.EncodeToString(expected[:])
	manifest, err := CatalogFromInventory([]Skill{skill})
	if err != nil {
		t.Fatal(err)
	}
	if manifest.Schema != CatalogSchemaVersion || manifest.Count != 4 || manifest.Skills[0].Revision != wantRevision || manifest.Skills[0].Bytes != int64(len(raw)) {
		t.Fatalf("catalog=%#v", manifest)
	}
	again, err := CatalogFromInventory([]Skill{skill})
	if err != nil || again.Revision != manifest.Revision {
		t.Fatalf("catalog is not deterministic: %#v err=%v", again, err)
	}
	if _, err := LoadRevisionFromInventory([]Skill{skill}, "unknown", 500_000, ""); err == nil || !strings.Contains(err.Error(), "unknown project skill") {
		t.Fatalf("unknown skill accepted: %v", err)
	}
	first, err := LoadRevisionFromInventory([]Skill{skill}, "unicode", 500_000, "")
	if err != nil {
		t.Fatal(err)
	}
	if first.Revision != wantRevision || first.Bytes != int64(len(raw)) || !first.Truncated || first.NextOffset == nil || first.Offset != 0 {
		t.Fatalf("first chunk=%#v", first)
	}
	if !strings.HasPrefix(first.Content, "---\nname: unicode") {
		t.Fatal("first chunk did not include exact original header")
	}
	next, err := LoadRevisionChunkFromInventory([]Skill{skill}, "unicode", 500_000, *first.NextOffset, "", first.Revision)
	if err != nil {
		t.Fatal(err)
	}
	if next.NextOffset != nil || next.Revision != first.Revision || next.NotModified || !next.Truncated {
		t.Fatalf("final chunk=%#v", next)
	}
	if first.Content+next.Content != string(raw) {
		t.Fatal("chunked load did not preserve original raw bytes")
	}
	unchanged, err := LoadRevisionFromInventory([]Skill{skill}, "unicode", 500_000, wantRevision)
	if err != nil {
		t.Fatal(err)
	}
	if !unchanged.NotModified || unchanged.Content != "" || unchanged.NextOffset != nil || unchanged.Truncated || unchanged.Revision != wantRevision {
		t.Fatalf("conditional load=%#v", unchanged)
	}
	if err := os.WriteFile(skill.Path, append(raw, []byte("updated\n")...), 0o600); err != nil {
		t.Fatal(err)
	}
	changed, err := LoadRevisionFromInventory([]Skill{skill}, "unicode", 500_000, wantRevision)
	if err != nil || changed.NotModified || changed.Revision == wantRevision {
		t.Fatalf("revision did not change: %#v err=%v", changed, err)
	}
	if _, err := LoadRevisionChunkFromInventory([]Skill{skill}, "unicode", 500_000, *first.NextOffset, "", first.Revision); err == nil || !strings.Contains(err.Error(), "revision changed") {
		t.Fatalf("stale next chunk accepted: %v", err)
	}
	newCatalog, err := CatalogFromInventory([]Skill{skill})
	if err != nil || manifest.Revision == newCatalog.Revision || manifest.Skills[0].Revision == newCatalog.Skills[0].Revision {
		t.Fatalf("catalog revision did not change: %#v err=%v", newCatalog, err)
	}
}

func TestRevisionChunkNeverSplitsUnicodeAndChecksBounds(t *testing.T) {
	skill := writeRevisionSkill(t, t.TempDir(), ".agents", "characters", "chars", "é你🙂é你🙂")
	manifest, err := CatalogFromInventory([]Skill{skill})
	if err != nil {
		t.Fatal(err)
	}
	first, err := LoadRevisionFromInventory([]Skill{skill}, "characters", 55, "")
	if err != nil {
		t.Fatal(err)
	}
	var text strings.Builder
	for chunk := first; ; {
		text.WriteString(chunk.Content)
		if chunk.NextOffset == nil {
			break
		}
		chunk, err = LoadRevisionChunkFromInventory([]Skill{skill}, "characters", 4, *chunk.NextOffset, "", first.Revision)
		if err != nil {
			t.Fatal(err)
		}
	}
	raw, err := os.ReadFile(skill.Path)
	if err != nil {
		t.Fatal(err)
	}
	if text.String() != string(raw) || first.Revision != manifest.Skills[0].Revision {
		t.Fatal("chunk offsets lost Unicode content")
	}
	bad := []struct {
		offset              int64
		ifChanged, expected string
		want                string
	}{
		{offset: -1, want: "offset"},
		{offset: int64(len(raw)) + 1, expected: first.Revision, want: "offset"},
		{offset: 1, want: "expected_revision"},
		{offset: 1, expected: first.Revision, ifChanged: first.Revision, want: "if_changed"},
		{ifChanged: "123", want: "sha256"},
		{expected: "sha256:ABC", want: "content hash"},
	}
	for _, tc := range bad {
		_, err := LoadRevisionChunkFromInventory([]Skill{skill}, "characters", 20, tc.offset, tc.ifChanged, tc.expected)
		if err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Fatalf("offset=%d if_changed=%q expected=%q error=%v", tc.offset, tc.ifChanged, tc.expected, err)
		}
	}
}

func TestRevisionCatalogKeepsEffectivePrecedenceAndBuiltinIdentity(t *testing.T) {
	configRoot := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", configRoot)
	workspace := t.TempDir()
	home := t.TempDir()
	workspaceNative := writeRevisionSkill(t, workspace, ".cm", "shared", "workspace", "workspace body")
	writeRevisionSkill(t, configRoot, "", "shared", "global", "global body")
	writeRevisionSkill(t, workspace, ".agents", "shared", "provider", "provider body")
	writeRevisionSkill(t, workspace, ".agents", "provider-only", "provider", "provider body")
	writeRevisionSkill(t, workspace, ".cm", BuiltinCreateRuleName, "shadow", "shadow body")
	policy := instructionpolicy.DefaultConfig()
	manifest, err := CatalogWithUserForWorkspace(workspace, workspace, home, policy)
	if err != nil {
		t.Fatal(err)
	}
	if manifest.Count != 5 || manifest.Skills[0].Name != "shared" || manifest.Skills[0].Path != workspaceNative.Path || manifest.Skills[1].Name != "provider-only" {
		t.Fatalf("resolved catalog precedence=%#v", manifest.Skills)
	}
	var seenBuiltin int
	for _, value := range manifest.Skills {
		if value.Name == BuiltinCreateRuleName {
			seenBuiltin++
			if !IsBuiltin(value.Skill) {
				t.Fatalf("builtin shadowed: %#v", value)
			}
		}
	}
	if seenBuiltin != 1 {
		t.Fatalf("builtin duplicates: %d", seenBuiltin)
	}
	loaded, err := LoadRevisionWithUser(workspace, home, "shared", 500_000, "", policy)
	if err != nil || loaded.Skill.Path != workspaceNative.Path || !strings.Contains(loaded.Content, "workspace body") {
		t.Fatalf("resolved load=%#v err=%v", loaded, err)
	}
	builtin, err := LoadRevisionFromInventory([]Skill{{Name: BuiltinCreateRuleName, Path: workspaceNative.Path, Source: ".cm"}}, BuiltinCreateRuleName, 500_000, "")
	if err != nil || !IsBuiltin(builtin.Skill) || strings.Contains(builtin.Content, "workspace body") {
		t.Fatalf("builtin load=%#v err=%v", builtin, err)
	}
}

func TestRevisionCatalogRejectsUnsafeOrStaleInventory(t *testing.T) {
	skill := writeRevisionSkill(t, t.TempDir(), ".agents", "safe", "safe", "safe body")
	inventory := []Skill{skill}
	if err := os.Remove(skill.Path); err != nil {
		t.Fatal(err)
	}
	if _, err := CatalogFromInventory(inventory); err == nil || !strings.Contains(err.Error(), "catalog skill \"safe\"") {
		t.Fatalf("stale inventory silently accepted: %v", err)
	}
	if _, err := LoadRevisionFromInventory(inventory, "safe", 500_000, ""); err == nil || !strings.Contains(err.Error(), "load skill \"safe\"") {
		t.Fatalf("stale load silently accepted: %v", err)
	}
	target := filepath.Join(t.TempDir(), "target")
	if err := os.WriteFile(target, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, skill.Path); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if _, err := CatalogFromInventory(inventory); err == nil || !strings.Contains(err.Error(), "non-symlink") {
		t.Fatalf("symlink inventory accepted: %v", err)
	}
	for _, path := range []string{"../SKILL.md", target, filepath.Join(filepath.Dir(skill.Path), "..", "safe", "SKILL.md")} {
		if _, err := LoadRevisionFromInventory([]Skill{{Name: "safe", Path: path}}, "safe", 500_000, ""); err == nil {
			t.Fatalf("unsafe path %q accepted", path)
		}
	}
}

func TestRevisionConcurrentAtomicReplacementNeverMixesContent(t *testing.T) {
	skill := writeRevisionSkill(t, t.TempDir(), ".agents", "swapping", "replace", strings.Repeat("a", 1024*1024))
	first, err := os.ReadFile(skill.Path)
	if err != nil {
		t.Fatal(err)
	}
	second := append([]byte(nil), first...)
	for i := range second {
		if second[i] == 'a' {
			second[i] = 'b'
		}
	}
	allowed := map[string]string{sha256Revision(first): string(first), sha256Revision(second): string(second)}
	var wg sync.WaitGroup
	stop := make(chan struct{})
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; ; i++ {
			select {
			case <-stop:
				return
			default:
			}
			tmp := filepath.Join(filepath.Dir(skill.Path), "replacement.tmp")
			data := first
			if i%2 == 0 {
				data = second
			}
			if err := os.WriteFile(tmp, data, 0o600); err != nil {
				return
			}
			if err := os.Rename(tmp, skill.Path); err != nil {
				return
			}
		}
	}()
	defer func() { close(stop); wg.Wait() }()
	for i := 0; i < 40; i++ {
		loaded, err := LoadRevisionFromInventory([]Skill{skill}, "swapping", 500_000, "")
		if err != nil {
			if strings.Contains(err.Error(), "changed while opening") || strings.Contains(err.Error(), "changed during revision read") {
				continue
			}
			t.Fatal(err)
		}
		if expected, ok := allowed[loaded.Revision]; !ok || loaded.Content != expected[:len(loaded.Content)] {
			t.Fatalf("mixed revision content: %s", loaded.Revision)
		}
		if loaded.NextOffset != nil {
			next, err := LoadRevisionChunkFromInventory([]Skill{skill}, "swapping", 500_000, *loaded.NextOffset, "", loaded.Revision)
			if err == nil {
				if next.Revision != loaded.Revision || loaded.Content+next.Content != allowed[loaded.Revision][:len(loaded.Content)+len(next.Content)] {
					t.Fatal("chunk content mismatched pinned revision")
				}
			} else if !strings.Contains(err.Error(), "revision changed") && !strings.Contains(err.Error(), "changed while opening") && !strings.Contains(err.Error(), "changed during revision read") {
				t.Fatal(err)
			}
		}
	}
}
