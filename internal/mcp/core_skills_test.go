package mcp

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"

	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/instructionpolicy"
	"go.mewis.me/codemcp/internal/skills"
	"go.mewis.me/codemcp/internal/tools"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestCanonicalSkillProjectionMatchesNativeResolver(t *testing.T) {
	configRoot := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, configRoot)
	root := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	root = item.Path
	if err := os.MkdirAll(filepath.Join(root, ".cm", "skills", "native"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".cm", "skills", "native", "SKILL.md"), []byte("---\nname: native\ndescription: native skill\n---\nnative body\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, ".newagent", "skills", "future"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".newagent", "skills", "future", "SKILL.md"), []byte("---\nname: future\ndescription: future skill\n---\nfuture body\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	runtime := tools.NewRuntime()
	runtime.Workspaces = manager

	want, err := skills.DiscoverWithUser(root, "", skillsPolicy(t))
	if err != nil {
		t.Fatal(err)
	}
	got, err := canonicalSkillInventory(context.Background(), runtime, item.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != len(want) {
		t.Fatalf("canonical inventory count=%d want=%d: %#v", len(got), len(want), got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("skill[%d]=%#v want %#v", i, got[i], want[i])
		}
	}
	if got[len(got)-3].Name != skills.BuiltinCreateRuleName || got[len(got)-2].Name != skills.BuiltinCreateSkillName || got[len(got)-1].Name != skills.BuiltinCreatePlanName {
		t.Fatalf("reserved builtins were not preserved at canonical tail: %#v", got)
	}
}

func TestCanonicalSkillLoadPreservesContentIdentity(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	root := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, ".cm", "skills", "sample", "SKILL.md")
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	content := "---\nname: sample\ndescription: sample skill\n---\nbody\n"
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	runtime := tools.NewRuntime()
	runtime.Workspaces = manager

	loaded, err := loadCanonicalSkill(runtime, item.ID, "sample", skillContentMaxBytes)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.Content != content || loaded.Truncated {
		t.Fatalf("loaded=%#v", loaded)
	}
	manifest := skillManifest(loaded)
	digest, _ := manifest["digest"].(string)
	if !strings.HasPrefix(digest, "sha256:") || len(strings.TrimPrefix(digest, "sha256:")) != 64 {
		t.Fatalf("digest=%q", digest)
	}

	builtin, err := loadCanonicalSkill(runtime, item.ID, skills.BuiltinCreateSkillName, skillContentMaxBytes)
	if err != nil {
		t.Fatal(err)
	}
	if !skills.IsBuiltin(builtin.Skill) || !strings.Contains(builtin.Content, "create_skill") {
		t.Fatalf("builtin=%#v", builtin)
	}
}

func TestSkillsExtensionManifestAndResourceRead(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	root := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, ".cm", "skills", "sample")
	if err := os.MkdirAll(filepath.Join(dir, "references"), 0o755); err != nil {
		t.Fatal(err)
	}
	manifest := "---\nname: sample\ndescription: sample skill\nlicense: MIT\n---\nbody\n"
	if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte(manifest), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "references", "note.txt"), []byte("support"), 0o644); err != nil {
		t.Fatal(err)
	}

	runtime := tools.NewRuntime()
	runtime.Workspaces = manager
	executor := NewFeatureExecutor(FeatureRegistryForRuntime(runtime), runtime, item.ID, "test")
	executor.Profile = OpenAIProfile()

	descriptor := DescribeProtocolWithFeatures(nil, executor.Registry)
	if _, ok := descriptor.Capabilities.Extensions[SkillsExtensionID]; !ok {
		t.Fatalf("skills extension missing: %#v", descriptor.Capabilities.Extensions)
	}
	listed, err := executor.Invoke(context.Background(), SkillsListMethod, map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	items, _ := listed["skills"].([]map[string]any)
	if len(items) == 0 {
		if generic, ok := listed["skills"].([]any); ok {
			for _, raw := range generic {
				if entry, ok := raw.(map[string]any); ok {
					items = append(items, entry)
				}
			}
		}
	}
	var entry map[string]any
	for _, candidate := range items {
		if candidate["name"] == "sample" {
			entry = candidate
			break
		}
	}
	if entry == nil {
		t.Fatalf("sample skill missing from list: %#v", listed)
	}
	frontmatter, _ := entry["frontmatter"].(map[string]any)
	if frontmatter["license"] != "MIT" {
		t.Fatalf("frontmatter lost fields: %#v", frontmatter)
	}
	uri, _ := entry["uri"].(string)
	got, err := executor.Invoke(context.Background(), SkillsGetMethod, map[string]any{"uri": uri})
	if err != nil {
		t.Fatal(err)
	}
	if got["uri"] != uri {
		t.Fatalf("skills/get uri=%#v want %q", got["uri"], uri)
	}
	if got["content"] != manifest || got["digest"] != digestBytes([]byte(manifest)) {
		t.Fatalf("skills/get content or digest differs from original manifest: %#v", got)
	}
	if _, exists := entry["content"]; exists {
		t.Fatal("skills/list must remain metadata-only")
	}
	listedResources, _ := entry["resources"].([]map[string]any)
	for _, resource := range listedResources {
		if resource["uri"] == uri && resource["digest"] != got["digest"] {
			t.Fatalf("skills/list manifest digest=%v, skills/get=%v", resource["digest"], got["digest"])
		}
	}
	resources, _ := entry["resources"].([]map[string]any)
	if len(resources) == 0 {
		if generic, ok := entry["resources"].([]any); ok {
			for _, raw := range generic {
				if resource, ok := raw.(map[string]any); ok {
					resources = append(resources, resource)
				}
			}
		}
	}
	if len(resources) != 2 {
		t.Fatalf("resources=%#v", entry["resources"])
	}
	for _, resource := range resources {
		resourceURI, _ := resource["uri"].(string)
		digest, _ := resource["digest"].(string)
		read, err := executor.ReadResource(context.Background(), resourceURI)
		if err != nil {
			t.Fatal(err)
		}
		var data []byte
		if read.Content.Text != nil {
			data = []byte(*read.Content.Text)
		} else {
			data = read.Content.Blob
		}
		if digest != digestBytes(data) {
			t.Fatalf("digest mismatch for %s: %q != %q", resourceURI, digest, digestBytes(data))
		}
	}
}

func TestOpenAISkillsProjectionEnforcesImportLimitsWithoutChangingBase(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	root := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 6; i++ {
		name := "skill-" + string(rune('a'+i))
		dir := filepath.Join(root, ".cm", "skills", name)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		content := "---\nname: " + name + "\ndescription: " + name + "\n---\nbody\n"
		if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	runtime := tools.NewRuntime()
	runtime.Workspaces = manager

	base := NewFeatureExecutor(FeatureRegistryForRuntime(runtime), runtime, item.ID, "test")
	base.Profile = BaseProfile()
	baseList, err := base.ListSkills(context.Background(), map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	baseSkills, _ := baseList["skills"].([]map[string]any)
	if len(baseSkills) < 6 {
		t.Fatalf("base skills unexpectedly restricted: %d", len(baseSkills))
	}
	if baseSkills[0]["name"] != "skill-a" {
		t.Fatalf("base profile ordering changed: %#v", baseSkills[0])
	}

	openai := NewFeatureExecutor(FeatureRegistryForRuntime(runtime), runtime, item.ID, "test")
	openai.Profile = OpenAIProfile()
	openAIList, err := openai.ListSkills(context.Background(), map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	openAISkills, _ := openAIList["skills"].([]map[string]any)
	if len(openAISkills) != openAIMaxSkills {
		t.Fatalf("openai skills=%d want=%d", len(openAISkills), openAIMaxSkills)
	}
	for index, builtin := range []string{skills.BuiltinCreateRuleName, skills.BuiltinCreateSkillName, skills.BuiltinCreatePlanName} {
		if openAISkills[index]["name"] != builtin {
			t.Fatalf("openai builtin priority[%d]=%v want %q", index, openAISkills[index]["name"], builtin)
		}
	}
	seen := map[string]bool{}
	cursor := ""
	for {
		params := map[string]any{}
		if cursor != "" {
			params["cursor"] = cursor
		}
		page, err := openai.ListSkills(context.Background(), params)
		if err != nil {
			t.Fatal(err)
		}
		entries := page["skills"].([]map[string]any)
		if len(entries) == 0 || len(entries) > openAIMaxSkills {
			t.Fatalf("openai page size=%d cursor=%q", len(entries), cursor)
		}
		for _, entry := range entries {
			name := entry["name"].(string)
			if seen[name] {
				t.Fatalf("openai skill %q appeared on multiple pages", name)
			}
			seen[name] = true
		}
		next, _ := page["nextCursor"].(string)
		if next == "" {
			break
		}
		if next == cursor {
			t.Fatalf("openai pagination did not advance from %q", cursor)
		}
		cursor = next
	}
	for _, required := range []string{"skill-a", "skill-b", "skill-c", "skill-d", "skill-e", "skill-f", skills.BuiltinCreateRuleName, skills.BuiltinCreateSkillName, skills.BuiltinCreatePlanName} {
		if !seen[required] {
			t.Fatalf("openai inventory missing %q across pages: %#v", required, seen)
		}
	}
	for _, params := range []map[string]any{{"cursor": "-1"}, {"cursor": "not-an-offset"}, {"cursor": "999999"}} {
		if _, err := openai.ListSkills(context.Background(), params); err == nil {
			t.Fatalf("accepted invalid cursor: %#v", params)
		}
	}

	oversized := skills.Skill{Name: "oversized", Description: "oversized", Source: ".cm"}
	dir := filepath.Join(root, ".cm", "skills", "oversized")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	oversized.Path = filepath.Join(dir, "SKILL.md")
	content := "---\nname: oversized\ndescription: oversized\n---\n" + strings.Repeat("x", openAIMaxManifestBytes)
	if err := os.WriteFile(oversized.Path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := buildSkillBundle(oversized, BaseProfile()); err != nil {
		t.Fatalf("base profile should remain standards-oriented: %v", err)
	}
	if _, err := buildSkillBundle(oversized, OpenAIProfile()); err == nil {
		t.Fatal("OpenAI profile accepted oversized SKILL.md")
	}
}

func TestSkillBundleRevisionTracksSupportingResources(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	root := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, ".cm", "skills", "bundle")
	if err := os.MkdirAll(filepath.Join(dir, "references"), 0o755); err != nil {
		t.Fatal(err)
	}
	manifest := "---\nname: bundle\ndescription: bundle skill\n---\nbody\n"
	if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte(manifest), 0o644); err != nil {
		t.Fatal(err)
	}
	supportPath := filepath.Join(dir, "references", "notes.txt")
	if err := os.WriteFile(supportPath, []byte("first"), 0o644); err != nil {
		t.Fatal(err)
	}
	runtime := tools.NewRuntime()
	runtime.Workspaces = manager
	executor := NewFeatureExecutor(FeatureRegistryForRuntime(runtime), runtime, item.ID, "test")
	uri := skillURI("bundle", "SKILL.md")
	read := func() (map[string]any, map[string]any) {
		t.Helper()
		listed, err := executor.ListSkills(context.Background(), nil)
		if err != nil {
			t.Fatal(err)
		}
		var entry map[string]any
		for _, candidate := range listed["skills"].([]map[string]any) {
			if candidate["name"] == "bundle" {
				entry = candidate
				break
			}
		}
		if entry == nil {
			t.Fatal("bundle skill missing from list")
		}
		got, err := executor.GetSkill(context.Background(), map[string]any{"uri": uri})
		if err != nil {
			t.Fatal(err)
		}
		if entry["bundle_revision"] != got["bundle_revision"] {
			t.Fatalf("list/get bundle revision mismatch: list=%v get=%v", entry["bundle_revision"], got["bundle_revision"])
		}
		return entry, got
	}
	first, firstGet := read()
	firstRevision, ok := first["bundle_revision"].(string)
	if !ok || !strings.HasPrefix(firstRevision, "sha256:") || len(firstRevision) != 71 {
		t.Fatalf("invalid bundle revision: %#v", first["bundle_revision"])
	}
	if firstGet["digest"] != digestBytes([]byte(manifest)) || firstGet["content"] != manifest {
		t.Fatalf("original manifest changed: %#v", firstGet)
	}
	if err := os.WriteFile(supportPath, []byte("second"), 0o644); err != nil {
		t.Fatal(err)
	}
	second, secondGet := read()
	if second["bundle_revision"] == firstRevision {
		t.Fatalf("support-only change did not invalidate bundle revision: %v", firstRevision)
	}
	if secondGet["digest"] != firstGet["digest"] || secondGet["content"] != firstGet["content"] {
		t.Fatalf("support-only edit changed SKILL.md identity: before=%#v after=%#v", firstGet, secondGet)
	}
	resources, _ := second["resources"].([]map[string]any)
	if len(resources) != 2 {
		t.Fatalf("support files missing: %#v", second)
	}
	for _, resource := range resources {
		if resource["uri"] == skillURI("bundle", "references/notes.txt") && resource["digest"] != digestBytes([]byte("second")) {
			t.Fatalf("support digest not updated: %#v", resource)
		}
	}
	bundle, err := buildSkillBundle(skills.Skill{Name: "bundle", Path: filepath.Join(dir, "SKILL.md"), Source: ".cm"}, BaseProfile())
	if err != nil {
		t.Fatal(err)
	}
	reverse := append([]skillResource(nil), bundle.Resources...)
	for i, j := 0, len(reverse)-1; i < j; i, j = i+1, j-1 {
		reverse[i], reverse[j] = reverse[j], reverse[i]
	}
	if skillBundleRevision(reverse) != second["bundle_revision"] {
		t.Fatal("bundle revision depends on resource enumeration order")
	}
}

func TestOpenAISkillPaginationReadsLaterSDKResources(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	root := t.TempDir()
	runtime := tools.NewRuntime()
	item, err := runtime.Workspaces.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 6; i++ {
		name := "skill-" + string(rune('a'+i))
		dir := filepath.Join(root, ".cm", "skills", name)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		content := "---\nname: " + name + "\ndescription: " + name + "\n---\nbody " + name + "\n"
		if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	transport, closeServer := conformanceTransport(t, ctx, cancel, runtime, item.ID, OpenAIProfile(), "stdio")
	defer closeServer()
	client := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "skill-pagination", Version: "1.0.0"}, nil)
	if err := sdkmcp.AddSendingCustomMethod[*conformanceSkillsListParams, *conformanceSkillsListResult](client, SkillsListMethod); err != nil {
		t.Fatal(err)
	}
	session, err := client.Connect(ctx, transport, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close()
	first, err := sdkmcp.CallCustomMethod[*conformanceSkillsListParams, *conformanceSkillsListResult](ctx, session, SkillsListMethod, &conformanceSkillsListParams{})
	if err != nil {
		t.Fatal(err)
	}
	if len(first.Skills) != openAIMaxSkills || first.NextCursor == "" {
		t.Fatalf("first page size=%d cursor=%q", len(first.Skills), first.NextCursor)
	}
	second, err := sdkmcp.CallCustomMethod[*conformanceSkillsListParams, *conformanceSkillsListResult](ctx, session, SkillsListMethod, &conformanceSkillsListParams{Cursor: first.NextCursor})
	if err != nil {
		t.Fatal(err)
	}
	var laterURI string
	for _, entry := range second.Skills {
		if entry.Name == "skill-f" {
			laterURI = entry.URI
		}
	}
	if laterURI == "" {
		t.Fatalf("later SDK page did not include skill-f: %#v", second)
	}
	resource, err := session.ReadResource(ctx, &sdkmcp.ReadResourceParams{URI: laterURI})
	if err != nil || len(resource.Contents) != 1 || !strings.Contains(resource.Contents[0].Text, "body skill-f") {
		t.Fatalf("later SDK skill resource=%#v err=%v", resource, err)
	}
}

func TestSkillsToolFallbackMatchesNativeSkillContent(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	root := t.TempDir()
	runtime := tools.NewRuntime()
	item, err := runtime.Workspaces.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, ".cm", "skills", "fallback")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	content := "---\nname: fallback\ndescription: fallback skill\n---\nfallback body\n"
	if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	executor := NewFeatureExecutor(FeatureRegistryForRuntime(runtime), runtime, item.ID, "test")

	native, err := executor.ReadResource(context.Background(), skillURI("fallback", "SKILL.md"))
	if err != nil {
		t.Fatal(err)
	}
	if native.Content.Text == nil || *native.Content.Text != content {
		t.Fatalf("native content=%#v", native.Content)
	}
	fallback, err := runtime.Registry.Call(context.Background(), "load_skill", map[string]any{
		"workspace_id": item.ID,
		"name":         "fallback",
		"max_bytes":    skillContentMaxBytes,
	})
	if err != nil {
		t.Fatal(err)
	}
	loaded, ok := fallback.StructuredContent.(skills.Loaded)
	if !ok {
		data, marshalErr := json.Marshal(fallback.StructuredContent)
		if marshalErr != nil {
			t.Fatal(marshalErr)
		}
		if unmarshalErr := json.Unmarshal(data, &loaded); unmarshalErr != nil {
			t.Fatal(unmarshalErr)
		}
	}
	if loaded.Content != content || loaded.Skill.Name != "fallback" {
		t.Fatalf("fallback=%#v", loaded)
	}
}

func TestDynamicSkillRefreshesNativeSkillsProjectionWithoutRestart(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	root := t.TempDir()
	manager := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
	item, err := manager.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	runtime := tools.NewRuntime()
	runtime.Workspaces = manager
	executor := NewFeatureExecutor(FeatureRegistryForRuntime(runtime), runtime, item.ID, "test")

	write := func(description, body string) {
		t.Helper()
		dir := filepath.Join(root, ".cm", "skills", "live-skill")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		content := "---\nname: live-skill\ndescription: " + description + "\n---\n" + body + "\n"
		if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	assertNative := func(want string) {
		t.Helper()
		listed, err := executor.Invoke(context.Background(), SkillsListMethod, map[string]any{})
		if err != nil {
			t.Fatal(err)
		}
		items, _ := listed["skills"].([]map[string]any)
		var uri string
		for _, entry := range items {
			if entry["name"] == "live-skill" {
				uri, _ = entry["uri"].(string)
				break
			}
		}
		if uri == "" {
			t.Fatalf("live-skill missing from native list: %#v", listed)
		}
		got, err := executor.Invoke(context.Background(), SkillsGetMethod, map[string]any{"uri": uri})
		if err != nil {
			t.Fatal(err)
		}
		if content, ok := got["content"].(string); !ok || !strings.Contains(content, want) || got["digest"] != digestBytes([]byte(content)) {
			t.Fatalf("skills/get must return current full content and its digest: %#v", got)
		}
		resources, _ := got["resources"].([]map[string]any)
		if len(resources) == 0 {
			t.Fatalf("skills/get resources=%#v", got)
		}
		read, err := executor.ReadResource(context.Background(), resources[0]["uri"].(string))
		if err != nil {
			t.Fatal(err)
		}
		if read.Content.Text == nil || !strings.Contains(*read.Content.Text, want) {
			t.Fatalf("native authored content=%#v want %q", read.Content, want)
		}
	}

	write("Live skill", "first live body")
	assertNative("first live body")
	write("Live skill updated", "second live body")
	assertNative("second live body")

	listed, err := executor.Invoke(context.Background(), SkillsListMethod, map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	items, _ := listed["skills"].([]map[string]any)
	builtins := map[string]string{
		skills.BuiltinCreateRuleName:  tools.CreateRuleToolName,
		skills.BuiltinCreateSkillName: tools.CreateSkillToolName,
		skills.BuiltinCreatePlanName:  tools.CreatePlanToolName,
	}
	for name, tool := range builtins {
		var uri string
		for _, entry := range items {
			if entry["name"] == name {
				uri, _ = entry["uri"].(string)
				break
			}
		}
		if uri == "" {
			t.Fatalf("builtin %q missing from native list", name)
		}
		got, err := executor.Invoke(context.Background(), SkillsGetMethod, map[string]any{"uri": uri})
		if err != nil {
			t.Fatal(err)
		}
		resources, _ := got["resources"].([]map[string]any)
		read, err := executor.ReadResource(context.Background(), resources[0]["uri"].(string))
		if err != nil {
			t.Fatal(err)
		}
		if read.Content.Text == nil || !strings.Contains(*read.Content.Text, tool) {
			t.Fatalf("builtin %q native content=%#v", name, read.Content)
		}
	}
}

func TestManagedSkillFilesystemProjectsThroughMCPWithoutRegistrationOrRestart(t *testing.T) {
	t.Setenv(configformat.EnvConfigDir, t.TempDir())
	root := t.TempDir()
	runtime := tools.NewRuntime()
	item, err := runtime.Workspaces.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	executor := NewFeatureExecutor(FeatureRegistryForRuntime(runtime), runtime, item.ID, "test")

	assertListed := func(name string) map[string]any {
		t.Helper()
		listed, err := executor.Invoke(context.Background(), SkillsListMethod, map[string]any{})
		if err != nil {
			t.Fatal(err)
		}
		items, _ := listed["skills"].([]map[string]any)
		for _, entry := range items {
			if entry["name"] == name {
				return entry
			}
		}
		t.Fatalf("skill %q missing from MCP inventory: %#v", name, listed)
		return nil
	}
	assertMissing := func(name string) {
		t.Helper()
		listed, err := executor.Invoke(context.Background(), SkillsListMethod, map[string]any{})
		if err != nil {
			t.Fatal(err)
		}
		items, _ := listed["skills"].([]map[string]any)
		for _, entry := range items {
			if entry["name"] == name {
				t.Fatalf("metadata-only skill %q leaked into MCP inventory: %#v", name, listed)
			}
		}
	}

	assertMissing("managed-mcp")
	skillsRoot := filepath.Join(root, ".cm", "skills")
	dir := filepath.Join(skillsRoot, "managed-mcp")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	content := "---\nname: managed-mcp\ndescription: Managed MCP skill\n---\nmanaged MCP body\n"
	if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	metadata := "{\n  \"schema\": 1,\n  \"skills\": {\n    \"ghost-managed\": {\n      \"source\": \"github:owner/repo\",\n      \"revision\": \"" + strings.Repeat("a", 40) + "\",\n      \"path\": \"ghost-managed\"\n    }\n  }\n}\n"
	if err := os.WriteFile(filepath.Join(skillsRoot, skills.ManagedSourcesFile), []byte(metadata), 0o600); err != nil {
		t.Fatal(err)
	}

	entry := assertListed("managed-mcp")
	assertMissing("ghost-managed")
	uri, _ := entry["uri"].(string)
	got, err := executor.Invoke(context.Background(), SkillsGetMethod, map[string]any{"uri": uri})
	if err != nil {
		t.Fatal(err)
	}
	resources, _ := got["resources"].([]map[string]any)
	if len(resources) == 0 {
		t.Fatalf("skills/get resources=%#v", got)
	}
	read, err := executor.ReadResource(context.Background(), resources[0]["uri"].(string))
	if err != nil {
		t.Fatal(err)
	}
	if read.Content.Text == nil || *read.Content.Text != content {
		t.Fatalf("managed MCP skill content=%#v", read.Content)
	}

	if err := os.Remove(filepath.Join(skillsRoot, skills.ManagedSourcesFile)); err != nil {
		t.Fatal(err)
	}
	assertListed("managed-mcp")
}

func skillsPolicy(t *testing.T) instructionpolicy.Config {
	t.Helper()
	return instructionpolicy.DefaultConfig()
}
