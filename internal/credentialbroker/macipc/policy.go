package macipc

import (
	"bytes"
	"encoding/json"
	"io"
	"regexp"
	"strconv"
)

const InstalledPolicyPath = "/Library/Application Support/CodeMCP/mac-helper-policy.json"

var launchdPID = regexp.MustCompile(`(?m)^[ \t]*pid = ([0-9]+)[ \t]*$`)

func parseLaunchdPID(data []byte) (int, error) {
	matches := launchdPID.FindAllSubmatch(data, -1)
	if len(matches) != 1 {
		return 0, ErrPolicy
	}
	pid, err := strconv.Atoi(string(matches[0][1]))
	if err != nil || pid <= 1 || strconv.Itoa(pid) != string(matches[0][1]) {
		return 0, ErrPolicy
	}
	return pid, nil
}

func decodeInstalledPolicy(data []byte) (Config, error) {
	var cfg Config
	if len(data) == 0 || len(data) > MaxFrameBytes {
		return cfg, ErrPolicy
	}
	check := json.NewDecoder(bytes.NewReader(data))
	if scanJSON(check, 0) != nil {
		return cfg, ErrPolicy
	}
	if _, err := check.Token(); err != io.EOF {
		return cfg, ErrPolicy
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(data, &fields) != nil {
		return cfg, ErrPolicy
	}
	expected := []string{
		"socket_path", "plist_path", "helper_path", "label", "controller_key_path", "helper_key_path",
		"replay_dir", "controller_uid", "worker_uid", "socket_gid", "scope",
	}
	if _, ok := fields["worker"]; ok {
		expected = append(expected, "worker")
	}
	if !exactFields(fields, expected) {
		return cfg, ErrPolicy
	}
	var scope map[string]json.RawMessage
	if json.Unmarshal(fields["scope"], &scope) != nil || !exactFields(scope, []string{
		"workspace_id", "attempt_id", "workspace_root", "root", "worker_uid",
	}) {
		return cfg, ErrPolicy
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if dec.Decode(&cfg) != nil || !validConfig(cfg) || overlapsPath(cfg.ReplayDir, InstalledPolicyPath) {
		return Config{}, ErrPolicy
	}
	return cfg, nil
}
