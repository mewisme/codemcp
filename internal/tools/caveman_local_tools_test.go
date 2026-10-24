package tools

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/integrations"
)

func TestCavemanLocalReadOptInAndStableRegistration(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime, workspaceID, root := newAdvancedRuntime(t)
	source := []byte(`{"events":[1,2],"state":"ok"}`)
	if err := os.WriteFile(filepath.Join(root, "events.json"), source, 0600); err != nil {
		t.Fatal(err)
	}
	schema, ok := runtime.Registry.Schema("caveman_local_read")
	if !ok {
		t.Fatal("missing local read tool")
	}
	var input struct {
		Required             []string                   `json:"required"`
		Properties           map[string]json.RawMessage `json:"properties"`
		AdditionalProperties bool                       `json:"additionalProperties"`
	}
	if err := json.Unmarshal(schema.InputSchema, &input); err != nil {
		t.Fatal(err)
	}
	if input.AdditionalProperties || len(input.Properties) != 4 || len(input.Required) != 2 ||
		input.Required[0] != "workspace_id" || input.Required[1] != "path" {
		t.Fatalf("unexpected strict opt-in schema: %s", schema.InputSchema)
	}
	for _, active := range []bool{true, false, true} {
		cfg := integrations.Default()
		cfg.Caveman.Active = active
		if err := runtime.SyncIntegrations(cfg); err != nil {
			t.Fatal(err)
		}
		updated, ok := runtime.Registry.Schema("caveman_local_read")
		if !ok || string(updated.InputSchema) != string(schema.InputSchema) {
			t.Fatalf("local read entry changed with active=%t", active)
		}
	}
	before, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	result, err := runtime.Call(context.Background(), "caveman_local_read", map[string]any{
		"workspace_id": workspaceID, "path": "events.json",
	})
	if err != nil || result.IsError {
		t.Fatalf("local preview err=%v result=%#v", err, result)
	}
	value, ok := result.StructuredContent.(cavemanLocalReadResult)
	if !ok {
		t.Fatalf("result type: %T", result.StructuredContent)
	}
	hash := sha256.Sum256(source)
	if value.Path != "events.json" || value.Mode != "json" || value.SizeBytes != len(source) ||
		value.SHA256 != hex.EncodeToString(hash[:]) || value.PotentiallyLossy || !value.Complete ||
		value.OutputBytes != len(source) || value.Summary != string(source) ||
		value.RecoveryTool != "read_text_file" || !strings.Contains(value.Summary, "events") ||
		!strings.Contains(value.Summary, "state") {
		t.Fatalf("wrong local summary: %#v", value)
	}
	disk, err := os.ReadFile(filepath.Join(root, "events.json"))
	if err != nil || string(disk) != string(source) {
		t.Fatalf("original source modified: %v", err)
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != len(before) {
		t.Fatalf("preview produced persistent copies: entries=%#v err=%v", entries, err)
	}
	for index := range before {
		if before[index].Name() != entries[index].Name() {
			t.Fatalf("preview changed workspace entries: before=%#v after=%#v", before, entries)
		}
	}
}

func TestCavemanLocalReadModeSummaries(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime, workspaceID, root := newAdvancedRuntime(t)
	tests := []struct {
		file, input, mode, contains string
	}{
		{"report.csv", "name,count\na,1\nb,2\n", "csv", "name,count"},
		{"setup.yaml", "name: sample\nitems:\n  - one\n", "yaml", "name: sample"},
		{"server.log", "startup\nWARN retry\nready\n", "log", "WARN retry"},
		{"custom.data", `{"ready":true}`, "json", "ready"},
	}
	for _, tt := range tests {
		t.Run(tt.file, func(t *testing.T) {
			if err := os.WriteFile(filepath.Join(root, tt.file), []byte(tt.input), 0600); err != nil {
				t.Fatal(err)
			}
			result, err := runtime.Call(context.Background(), "caveman_local_read", map[string]any{
				"workspace_id": workspaceID, "path": tt.file, "mode": tt.mode,
			})
			if err != nil || result.IsError {
				t.Fatalf("preview err=%v result=%#v", err, result)
			}
			value := result.StructuredContent.(cavemanLocalReadResult)
			if value.Mode != tt.mode || !strings.Contains(value.Summary, tt.contains) {
				t.Fatalf("unexpected summary: %#v", value)
			}
		})
	}
}

func TestCavemanLocalReadRejectsUnauthorizedAndUnsafePaths(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime, workspaceID, root := newAdvancedRuntime(t)
	otherRoot := t.TempDir()
	second, err := runtime.Workspaces.Register(otherRoot)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "safe"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"safe/content.txt", "safe/.env", "safe/credentials.json", "safe/private-key.pem", "safe/api_key.json"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("test"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink("content.txt", filepath.Join(root, "safe", "link.txt")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(".env", filepath.Join(root, "safe", "env-link.log")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("safe", filepath.Join(root, "linked-dir")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(otherRoot, filepath.Join(root, "external-dir")); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name string
		args map[string]any
	}{
		{"foreign workspace", map[string]any{"workspace_id": second.ID, "path": "safe/content.txt"}},
		{"unknown workspace", map[string]any{"workspace_id": "ws_unknown", "path": "safe/content.txt"}},
		{"absolute", map[string]any{"workspace_id": workspaceID, "path": filepath.Join(root, "safe/content.txt")}},
		{"traversal", map[string]any{"workspace_id": workspaceID, "path": "../" + filepath.Base(otherRoot) + "/outside.txt"}},
		{"dot traversal", map[string]any{"workspace_id": workspaceID, "path": "safe/../safe/content.txt"}},
		{"backslash", map[string]any{"workspace_id": workspaceID, "path": "safe\\content.txt"}},
		{"file symlink", map[string]any{"workspace_id": workspaceID, "path": "safe/link.txt"}},
		{"env file symlink", map[string]any{"workspace_id": workspaceID, "path": "safe/env-link.log"}},
		{"directory symlink", map[string]any{"workspace_id": workspaceID, "path": "linked-dir/content.txt"}},
		{"external symlink", map[string]any{"workspace_id": workspaceID, "path": "external-dir/outside.txt"}},
		{"non-regular", map[string]any{"workspace_id": workspaceID, "path": "safe"}},
		{"env secret", map[string]any{"workspace_id": workspaceID, "path": "safe/.env"}},
		{"credential secret", map[string]any{"workspace_id": workspaceID, "path": "safe/credentials.json"}},
		{"pem secret", map[string]any{"workspace_id": workspaceID, "path": "safe/private-key.pem"}},
		{"api key secret", map[string]any{"workspace_id": workspaceID, "path": "safe/api_key.json"}},
		{"managed directory", map[string]any{"workspace_id": workspaceID, "path": ".cm/tmp/missing"}},
		{"unknown arg", map[string]any{"workspace_id": workspaceID, "path": "safe/content.txt", "output": "remote"}},
		{"invalid mode", map[string]any{"workspace_id": workspaceID, "path": "safe/content.txt", "mode": "http"}},
		{"invalid max_bytes", map[string]any{"workspace_id": workspaceID, "path": "safe/content.txt", "max_bytes": -1}},
		{"too large limit", map[string]any{"workspace_id": workspaceID, "path": "safe/content.txt", "max_bytes": cavemanLocalMaxBytes + 1}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			result, err := runtime.Call(context.Background(), "caveman_local_read", tc.args)
			if err == nil && !result.IsError {
				t.Fatalf("accepted unsafe request: %#v", result.StructuredContent)
			}
		})
	}
}

func TestCavemanLocalReadRejectsRestoredSymlinkSwap(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "reports"), 0700); err != nil {
		t.Fatal(err)
	}
	safe := filepath.Join(root, "reports", "status.log")
	secret := filepath.Join(root, "reports", ".env")
	if err := os.WriteFile(safe, []byte("public test fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(secret, []byte("protected test fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	rootDir, err := os.OpenRoot(root)
	if err != nil {
		t.Fatal(err)
	}
	defer rootDir.Close()
	path := &rootedPath{root: rootDir, relative: filepath.Join("reports", "status.log")}
	openedProtected := false
	data, err := readCavemanLocalRegularFile(path, func(dir *os.Root, name string) (*os.File, error) {
		backup := safe + ".saved"
		if err := os.Rename(safe, backup); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(".env", safe); err != nil {
			_ = os.Rename(backup, safe)
			t.Skipf("symlinks unavailable: %v", err)
		}
		file, openErr := dir.Open(name)
		if openErr == nil {
			secretInfo, statErr := os.Stat(secret)
			if statErr != nil {
				t.Fatal(statErr)
			}
			fileInfo, statErr := file.Stat()
			if statErr != nil {
				t.Fatal(statErr)
			}
			openedProtected = os.SameFile(secretInfo, fileInfo)
		}
		if err := os.Remove(safe); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(backup, safe); err != nil {
			t.Fatal(err)
		}
		return file, openErr
	})
	if !openedProtected || err == nil || len(data) != 0 {
		t.Fatalf("symlink swap leaked data: opened_protected=%t bytes=%d err=%v", openedProtected, len(data), err)
	}
	original, err := os.ReadFile(safe)
	if err != nil || string(original) != "public test fixture" {
		t.Fatalf("original path not restored: data=%q err=%v", original, err)
	}
}

func TestCavemanLocalReadBoundsInvalidAndBinaryData(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime, workspaceID, root := newAdvancedRuntime(t)
	files := map[string][]byte{
		"large.log":  []byte(strings.Repeat("log-line\n", 200000)),
		"binary.txt": {0, 1, 2},
		"utf8.txt":   {0xff, 0xfe},
	}
	for name, data := range files {
		if err := os.WriteFile(filepath.Join(root, name), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, tt := range []struct {
		path string
		args map[string]any
	}{
		{"large.log", map[string]any{"max_bytes": 1024}},
		{"binary.txt", nil},
		{"utf8.txt", nil},
	} {
		args := map[string]any{"workspace_id": workspaceID, "path": tt.path}
		for key, value := range tt.args {
			args[key] = value
		}
		result, err := runtime.Call(context.Background(), "caveman_local_read", args)
		if err == nil && !result.IsError {
			t.Fatalf("accepted invalid input %s", tt.path)
		}
	}
}

func TestCavemanLocalReadIncompletePreviewPreservesSignals(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime, workspaceID, root := newAdvancedRuntime(t)
	var source strings.Builder
	for i := 0; i < 300; i++ {
		if i == 217 {
			source.WriteString("ERROR job-id=run-217 failed for expected-test-fixture\n")
		} else {
			source.WriteString("INFO regular event completed normally\n")
		}
	}
	path := filepath.Join(root, "task.log")
	if err := os.WriteFile(path, []byte(source.String()), 0600); err != nil {
		t.Fatal(err)
	}
	result, err := runtime.Call(context.Background(), "caveman_local_read", map[string]any{
		"workspace_id": workspaceID, "path": "task.log", "max_bytes": 2048,
	})
	if err != nil || result.IsError {
		t.Fatalf("bounded read err=%v result=%#v", err, result)
	}
	value := result.StructuredContent.(cavemanLocalReadResult)
	if value.Complete || !value.PotentiallyLossy || value.Notice == "" ||
		value.OutputBytes > 2048 || value.OutputBytes != len(value.Summary) ||
		!strings.Contains(value.Summary, "job-id=run-217") ||
		!strings.Contains(value.Summary, "INCOMPLETE") {
		t.Fatalf("lost omission/signal metadata: %#v", value)
	}
	original, err := os.ReadFile(path)
	if err != nil || string(original) != source.String() {
		t.Fatalf("source was not preserved: %v", err)
	}
}
