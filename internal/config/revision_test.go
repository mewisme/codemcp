package config

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"

	"go.mewis.me/codemcp/internal/configformat"
	"go.mewis.me/codemcp/internal/secretstore"
	"go.mewis.me/codemcp/internal/tunnel"
)

func TestConfigRevisionMonotonicAndPreservesUnknownFields(t *testing.T) {
	t.Cleanup(secretstore.UseFileForTesting())
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	cfg := Default()
	if err := SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	revision, err := RevisionAt(root)
	if err != nil || revision != 1 {
		t.Fatalf("initial revision = %d, %v", revision, err)
	}
	path := filepath.Join(root, "config.json")
	var original map[string]any
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &original); err != nil {
		t.Fatal(err)
	}
	original["future_extension"] = map[string]any{"enabled": true, "id": "preserve-me"}
	modified, err := json.Marshal(original)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, modified, 0600); err != nil {
		t.Fatal(err)
	}
	next, err := UpdateAtRevision(root, revision, func(current *Config) error {
		current.Telemetry.Enabled = !current.Telemetry.Enabled
		return nil
	})
	if err != nil || next != 2 {
		t.Fatalf("revision transaction result = %d, %v", next, err)
	}
	data, err = os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var saved map[string]any
	if err := json.Unmarshal(data, &saved); err != nil {
		t.Fatal(err)
	}
	extension, ok := saved["future_extension"].(map[string]any)
	if !ok || extension["id"] != "preserve-me" {
		t.Fatalf("unknown released field was lost: %v", saved["future_extension"])
	}
	if got, err := RevisionAt(root); err != nil || got != 2 {
		t.Fatalf("committed generation = %d, %v", got, err)
	}
	if _, err := UpdateAtRevision(root, revision, func(*Config) error {
		t.Fatal("stale revision executed mutation callback")
		return nil
	}); !errors.Is(err, ErrConfigRevisionConflict) {
		t.Fatalf("stale revision was accepted: %v", err)
	}
}

func TestConfigRevisionConcurrentWritersRejectStale(t *testing.T) {
	t.Cleanup(secretstore.UseFileForTesting())
	root := t.TempDir()
	if err := SaveAt(root, Default()); err != nil {
		t.Fatal(err)
	}
	expected, err := RevisionAt(root)
	if err != nil {
		t.Fatal(err)
	}
	const writers = 12
	start := make(chan struct{})
	results := make(chan error, writers)
	var group sync.WaitGroup
	for i := 0; i < writers; i++ {
		group.Add(1)
		go func(i int) {
			defer group.Done()
			<-start
			_, err := UpdateAtRevision(root, expected, func(cfg *Config) error {
				cfg.Telemetry.Enabled = i%2 == 0
				return nil
			})
			results <- err
		}(i)
	}
	close(start)
	group.Wait()
	close(results)
	success, conflicts := 0, 0
	for err := range results {
		switch {
		case err == nil:
			success++
		case errors.Is(err, ErrConfigRevisionConflict):
			conflicts++
		default:
			t.Fatalf("unexpected update error: %v", err)
		}
	}
	if success != 1 || conflicts != writers-1 {
		t.Fatalf("CAS admitted %d writers and %d conflicts", success, conflicts)
	}
	if got, err := RevisionAt(root); err != nil || got != expected+1 {
		t.Fatalf("revision skipped or duplicated: %d, %v", got, err)
	}
}

func TestConfigRevisionRejectsImplicitCredentialChange(t *testing.T) {
	t.Cleanup(secretstore.UseFileForTesting())
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	cfg := Default()
	cfg.Tunnel.APIKey = "unchanged-private-token"
	if err := SaveAt(root, cfg); err != nil {
		t.Fatal(err)
	}
	revision, err := RevisionAt(root)
	if err != nil {
		t.Fatal(err)
	}
	_, err = UpdateAtRevision(root, revision, func(next *Config) error {
		next.Tunnel.APIKey = ""
		return nil
	})
	if err == nil || !strings.Contains(err.Error(), "explicit Keep/Set/Clear/Revoke") {
		t.Fatalf("implicit credential deletion was accepted: %v", err)
	}
	if current, err := secretstore.New(root).Get(tunnelRuntimeSecretName); err != nil || current != cfg.Tunnel.APIKey {
		t.Fatalf("credential lost after rejected mutation: %v", err)
	}
	if current, err := RevisionAt(root); err != nil || current != revision {
		t.Fatalf("rejected mutation advanced revision: %d, %v", current, err)
	}
}

func TestConfigRevisionRejectsInvalidGenerationWithoutReset(t *testing.T) {
	t.Cleanup(secretstore.UseFileForTesting())
	for _, generation := range []string{"0", "-1", "1.5", "null", "\"invalid\"", "9223372036854775808"} {
		t.Run(generation, func(t *testing.T) {
			root := t.TempDir()
			if err := SaveAt(root, Default()); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(root, "config.json")
			data, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			var value map[string]json.RawMessage
			if err := json.Unmarshal(data, &value); err != nil {
				t.Fatal(err)
			}
			value[configGenerationField] = json.RawMessage(generation)
			modified, err := json.Marshal(value)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, modified, 0600); err != nil {
				t.Fatal(err)
			}
			if _, err := RevisionAt(root); err == nil {
				t.Fatal("invalid generation accepted on load")
			}
			if err := SaveAt(root, Default()); err == nil {
				t.Fatal("invalid generation accepted on save")
			}
			if after, err := os.ReadFile(path); err != nil || string(after) != string(modified) {
				t.Fatalf("invalid revision was overwritten: %v", err)
			}
		})
	}
}

func TestConfigRevisionChildCAS(t *testing.T) {
	root := os.Getenv("CM_CONFIG_CAS_CHILD_ROOT")
	if root == "" {
		return
	}
	expected, err := strconv.ParseInt(os.Getenv("CM_CONFIG_CAS_CHILD_REVISION"), 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	_, err = UpdateAtRevision(root, expected, func(cfg *Config) error {
		cfg.Telemetry.Enabled = !cfg.Telemetry.Enabled
		return nil
	})
	switch {
	case err == nil:
		t.Log("config-cas-committed")
	case errors.Is(err, ErrConfigRevisionConflict):
		t.Log("config-cas-stale")
	default:
		t.Fatal(err)
	}
}

func TestConfigRevisionCASAcrossProcesses(t *testing.T) {
	t.Cleanup(secretstore.UseFileForTesting())
	root := t.TempDir()
	if err := SaveAt(root, Default()); err != nil {
		t.Fatal(err)
	}
	expected, err := RevisionAt(root)
	if err != nil {
		t.Fatal(err)
	}
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	commands := make([]*exec.Cmd, 2)
	for i := range commands {
		command := exec.Command(executable, "-test.run=^TestConfigRevisionChildCAS$", "-test.v")
		command.Env = append(os.Environ(),
			"CM_CONFIG_CAS_CHILD_ROOT="+root,
			"CM_CONFIG_CAS_CHILD_REVISION="+strconv.FormatInt(expected, 10))
		commands[i] = command
	}
	type result struct {
		output []byte
		err    error
	}
	results := make(chan result, len(commands))
	var group sync.WaitGroup
	for _, command := range commands {
		group.Add(1)
		go func(command *exec.Cmd) {
			defer group.Done()
			output, err := command.CombinedOutput()
			results <- result{output: output, err: err}
		}(command)
	}
	group.Wait()
	close(results)
	committed, stale := 0, 0
	for item := range results {
		if item.err != nil {
			t.Fatalf("child config CAS failed: %v: %s", item.err, item.output)
		}
		switch {
		case strings.Contains(string(item.output), "config-cas-committed"):
			committed++
		case strings.Contains(string(item.output), "config-cas-stale"):
			stale++
		default:
			t.Fatalf("child did not report a CAS result: %s", item.output)
		}
	}
	if committed != 1 || stale != 1 {
		t.Fatalf("cross-process CAS results committed=%d stale=%d", committed, stale)
	}
	if current, err := RevisionAt(root); err != nil || current != expected+1 {
		t.Fatalf("cross-process generation = %d, %v", current, err)
	}
}

func TestConfigRevisionRestoredAfterFailedCredentialPersistence(t *testing.T) {
	t.Cleanup(secretstore.UseFileForTesting())
	root := t.TempDir()
	if err := SaveAt(root, Default()); err != nil {
		t.Fatal(err)
	}
	revision, err := RevisionAt(root)
	if err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(filepath.Join(root, "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	changed := Default()
	changed.Telemetry.Enabled = !changed.Telemetry.Enabled
	failure := errors.New("injected transaction failure")
	err = saveAtWithSecretSaver(filepath.Join(root, "config.json"), filepath.Join(root, "tunnel.json"), changed, func(string, tunnel.Config) error {
		return failure
	})
	if !errors.Is(err, failure) {
		t.Fatalf("save did not report persistence failure: %v", err)
	}
	if current, readErr := RevisionAt(root); readErr != nil || current != revision {
		t.Fatalf("failed transaction consumed committed generation: %d, revision error=%v; save error=%v", current, readErr, err)
	}
	if after, err := os.ReadFile(filepath.Join(root, "config.json")); err != nil || string(after) != string(before) {
		t.Fatalf("failed transaction changed durable JSON: %v", err)
	}
}

func TestStableConfigSnapshotRetriesWhenGenerationChangesMidRead(t *testing.T) {
	t.Cleanup(secretstore.UseFileForTesting())
	root := t.TempDir()
	t.Setenv(configformat.EnvConfigDir, root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	if err := SaveAt(root, Default()); err != nil {
		t.Fatal(err)
	}
	start, err := Revision()
	if err != nil {
		t.Fatal(err)
	}
	var calls int
	cfg, revision, err := loadStableConfigRevision(func() (Config, error) {
		calls++
		current, err := LoadAt(root)
		if err != nil {
			return Config{}, err
		}
		if calls == 1 {
			changed := current
			changed.Telemetry.Enabled = !current.Telemetry.Enabled
			if err := SaveAt(root, changed); err != nil {
				return Config{}, err
			}
		}
		return current, nil
	})
	if err != nil || calls != 2 || revision != start+1 {
		t.Fatalf("stable snapshot failed to retry: rev=%d calls=%d err=%v", revision, calls, err)
	}
	latest, err := LoadAt(root)
	if err != nil || cfg.Telemetry.Enabled != latest.Telemetry.Enabled {
		t.Fatalf("stable snapshot returned a pre-commit config: %v", err)
	}
	runtimeConfig, runtimeRevision, err := LoadRuntimeWithRevision()
	if err != nil || runtimeRevision != revision || runtimeConfig.Telemetry.Enabled != latest.Telemetry.Enabled {
		t.Fatalf("runtime snapshot does not match durable revision: revision=%d err=%v", runtimeRevision, err)
	}
}
