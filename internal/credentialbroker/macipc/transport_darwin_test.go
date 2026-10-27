//go:build darwin

package macipc

import (
	"context"
	"errors"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

func TestLaunchdPlistPolicyRejectsUntrustedConfiguration(t *testing.T) {
	cfg := Config{Label: "org.codemcp.helper", HelperPath: "/usr/local/libexec/codemcp-helper"}
	plist := `<plist version="1.0"><dict><key>Label</key><string>org.codemcp.helper</string><key>UserName</key><string>root</string><key>GroupName</key><string>wheel</string><key>ProgramArguments</key><array><string>/usr/local/libexec/codemcp-helper</string></array><key>RunAtLoad</key><true/><key>KeepAlive</key><true/></dict></plist>`
	if !plistPolicy([]byte(plist), cfg) {
		t.Fatal("valid root launchd job rejected")
	}
	for _, bad := range []string{
		strings.Replace(plist, "<string>root</string>", "<string>controller</string>", 1),
		strings.Replace(plist, "<key>GroupName</key><string>wheel</string>", "", 1),
		strings.Replace(plist, "<key>GroupName</key><string>wheel</string>", "<key>GroupName</key><string>staff</string>", 1),
		strings.Replace(plist, "</dict>", "<key>GroupName</key><string>wheel</string></dict>", 1),
		strings.Replace(plist, "<true/>", "<false/>", 1),
		strings.Replace(plist, "</dict>", "<key>EnvironmentVariables</key><dict><key>DYLD_INSERT_LIBRARIES</key><string>/tmp/x</string></dict></dict>", 1),
		strings.Replace(plist, "</dict>", "<key>Label</key><string>org.codemcp.helper</string></dict>", 1),
		strings.Replace(plist, "</array>", "<string>/tmp/other</string></array>", 1),
		strings.Replace(plist, "/usr/local/libexec/codemcp-helper", "/tmp/untrusted", 1),
	} {
		if plistPolicy([]byte(bad), cfg) {
			t.Fatal("unsafe launchd job accepted")
		}
	}
}

func TestBrokerLaunchdArgumentsAreExactAndIndependent(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	data := `<plist version="1.0"><dict><key>Label</key><string>me.mewis.codemcp.broker</string><key>UserName</key><string>_codemcp_broker</string><key>GroupName</key><string>_codemcp_broker</string><key>ProgramArguments</key><array><string>/Library/PrivilegedHelperTools/me.mewis.codemcp.broker</string><string>--service-policy=/Library/Application Support/CodeMCP/broker-service.json</string></array><key>RunAtLoad</key><true/><key>KeepAlive</key><true/></dict></plist>`
	args := []string{BrokerExecutablePath, "--service-policy=" + BrokerPolicyPath}
	if !plistIdentityPolicy([]byte(data), BrokerLaunchdLabel, BrokerExecutablePath, BrokerAccountName, BrokerAccountName, args) {
		t.Fatal("reviewed broker startup refused")
	}
	for _, bad := range []string{
		strings.Replace(data, "<string>_codemcp_broker</string>", "<string>root</string>", 1),
		strings.Replace(data, "</array>", "<string>--status</string></array>", 1),
		strings.Replace(data, "broker-service.json", "other.json", 1),
	} {
		if plistIdentityPolicy([]byte(bad), BrokerLaunchdLabel, BrokerExecutablePath, BrokerAccountName, BrokerAccountName, args) {
			t.Fatal("changed launchd service authority accepted")
		}
	}
}

func TestKernelPeerGroupExclusions(t *testing.T) {
	cred := unix.Xucred{Uid: 502, Ngroups: 2}
	cred.Groups[0], cred.Groups[1] = 20, 504
	if !peerInGroup(cred, 504) || peerInGroup(cred, 505) {
		t.Fatal("kernel peer group membership not enforced")
	}
	cred.Ngroups = -1
	if peerInGroup(cred, 504) {
		t.Fatal("negative group count accepted")
	}
}

func TestPreprovisionedRootReplaySurvivesRestart(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	path := os.Getenv("CODEMCP_MACIPC_TEST_REPLAY_DIR")
	if os.Getuid() != 0 || os.Geteuid() != 0 || path == "" {
		t.Skip("requires explicit preprovisioned root fixture and root test process")
	}
	if !strings.HasPrefix(filepath.Base(path), "codemcp-replay-test-") {
		t.Fatal("fixture path must be dedicated to testing")
	}
	if _, err := user.LookupId("0"); err != nil {
		t.Skip("real root principal unavailable")
	}
	controller := os.Getenv("CODEMCP_MACIPC_TEST_CONTROLLER_UID")
	worker := os.Getenv("CODEMCP_MACIPC_TEST_WORKER_UID")
	socketGroup := os.Getenv("CODEMCP_MACIPC_TEST_SOCKET_GID")
	cid, e1 := strconv.ParseUint(controller, 10, 32)
	wid, e2 := strconv.ParseUint(worker, 10, 32)
	gid, e3 := strconv.ParseUint(socketGroup, 10, 32)
	if e1 != nil || e2 != nil || e3 != nil || cid == 0 || wid == 0 || cid == wid {
		t.Skip("distinct real controller, worker and group principals required")
	}
	controllerAllowed, err := inGroup(uint32(cid), uint32(gid))
	if err != nil || !controllerAllowed {
		t.Skip("controller is not in isolated socket group")
	}
	workerAllowed, err := inGroup(uint32(wid), uint32(gid))
	if err != nil || workerAllowed {
		t.Skip("worker group exclusion not verified")
	}
	first, err := openReplayStore(path)
	if err != nil {
		t.Fatalf("preprovisioned root replay directory rejected: %v", err)
	}
	req, err := newRequest(testScope(), testKey())
	if err != nil {
		t.Fatal(err)
	}
	if err := first.consume(req.Nonce); err != nil {
		first.Close()
		t.Fatalf("first nonce denied: %v", err)
	}
	first.Close()
	second, err := openReplayStore(path)
	if err != nil {
		t.Fatalf("restart refused persisted store: %v", err)
	}
	defer second.Close()
	if err := second.consume(req.Nonce); !errors.Is(err, ErrAuth) {
		t.Fatal("replay accepted after helper restart")
	}
	if err := second.consume(strings.Repeat("G", 64)); !errors.Is(err, ErrAuth) {
		t.Fatal("noncanonical marker accepted")
	}
}

func TestUnprovisionedLaunchdAlwaysDenied(t *testing.T) {
	if err := VerifyLaunchdPolicy(context.Background(), Config{}); !errors.Is(err, ErrPolicy) {
		t.Fatalf("expected denied launchd policy, got %v", err)
	}
	if _, err := NewServer(context.Background(), Config{}); err == nil {
		t.Fatal("unprovisioned root helper accepted")
	}
}
