package macipc

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func policyFixture() Config {
	return Config{SocketPath: "/private/run/codemcp.sock", PlistPath: "/Library/LaunchDaemons/org.codemcp.helper.plist",
		HelperPath: "/usr/local/libexec/codemcp-helper", Label: "org.codemcp.helper",
		ControllerKeyPath: "/Users/controller/.private/key", HelperKeyPath: "/private/var/db/codemcp/key",
		ReplayDir: "/private/var/db/codemcp-replay", ControllerUID: 502, WorkerUID: 503,
		SocketGID: 504, Scope: testScope()}
}

func TestInstalledPolicyRejectsForgedAndMutatingJSON(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	data, err := json.Marshal(policyFixture())
	if err != nil {
		t.Fatal(err)
	}
	got, err := decodeInstalledPolicy(data)
	if err != nil || got != policyFixture() {
		t.Fatalf("valid preinstalled policy rejected: %v", err)
	}
	for _, invalid := range [][]byte{
		bytes.Replace(data, []byte(`"socket_path"`), []byte(`"Socket_Path"`), 1),
		bytes.Replace(data, []byte(`"controller_uid":502`), []byte(`"controller_uid":0`), 1),
		bytes.Replace(data, []byte(`"socket_gid":504`), []byte(`"socket_gid":0`), 1),
		bytes.Replace(data, []byte(`"label"`), []byte(`"Label"`), 1),
		bytes.Replace(data, []byte(`"scope":{`), []byte(`"scope":{"worker_uid":503,`), 1),
		bytes.Replace(data, []byte(`"scope":{`), []byte(`"scope":{"operation":"worker.provision",`), 1),
		append(append([]byte{}, data[:len(data)-1]...), []byte(`,"command":"install"}`)...),
		[]byte(strings.Repeat(" ", MaxFrameBytes+1)),
		[]byte(`{"label":"a","label":"b"}`),
	} {
		if _, err := decodeInstalledPolicy(invalid); !errors.Is(err, ErrPolicy) {
			t.Fatalf("untrusted policy accepted: %s", invalid[:min(len(invalid), 256)])
		}
	}
}

func TestSocketParentMustBeRootOwnedAndControllerGroupOnly(t *testing.T) {
	if !trustedSocketParent(0, 504, posixDir|0710, 504) {
		t.Fatal("isolated root-owned socket directory denied")
	}
	for _, tc := range []struct {
		uid, gid, mode uint32
	}{
		{502, 504, posixDir | 0710},
		{0, 503, posixDir | 0710},
		{0, 504, posixDir | 0770},
		{0, 504, posixDir | 0755},
		{0, 504, posixDir | 0700},
		{0, 504, posixFile | 0710},
		{0, 504, 0120000 | 0710},
	} {
		if trustedSocketParent(tc.uid, tc.gid, tc.mode, 504) {
			t.Fatalf("unsafe socket parent accepted: %+v", tc)
		}
	}
}

func TestLaunchdPIDRejectsAmbiguousAndForgedOutput(t *testing.T) {
	pid, err := parseLaunchdPID([]byte("state = running\n    pid = 1234\nlast exit = 0\n"))
	if err != nil || pid != 1234 {
		t.Fatalf("expected exact launchd PID, got %d: %v", pid, err)
	}
	for _, output := range []string{
		"pid = 0\n", "pid = 1\n", "pid = 001234\n", "pid = -2\n",
		"PID = 1234\n", "somepid = 1234\n", "pid = 1234extra\n",
		"pid = 1234\npid = 5678\n", "unknown = 1234\n", "pid = 99999999999999999999999999\n",
	} {
		if _, err := parseLaunchdPID([]byte(output)); !errors.Is(err, ErrPolicy) {
			t.Fatalf("ambiguous launchd process accepted: %q", output)
		}
	}
}
