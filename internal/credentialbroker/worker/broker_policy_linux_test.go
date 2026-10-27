//go:build linux

package worker

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

func brokerPolicyFixture() LinuxBrokerPolicy {
	return LinuxBrokerPolicy{Version: 1, Socket: "/run/codemcp/ipc/broker.sock",
		BrokerUID: 31001, ControllerUID: 31002, SocketGID: 31004,
		Worker: &LinuxBrokerWorkerPolicy{
			Config: Config{BrokerUID: 31001, BrokerGID: 31001, ControllerUID: 31002, ControllerGID: 31002,
				StagingParent: "/var/lib/codemcp/staging", LeaseDir: "/var/lib/codemcp/leases",
				OperatorConfigRoots: []string{"/home/operator with space/.cm"}},
			GrantKeyFile: "/var/lib/codemcp/grant-keys/worker.key", NonceDir: "/var/lib/codemcp/worker-nonces",
			HelperSocket: "/run/codemcp/worker-helper/resource.sock", SupervisorID: strings.Repeat("a", 64),
		}}
}

func TestBrokerPolicyRoundTripAndAmbiguousInput(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	policy := brokerPolicyFixture()
	data, err := json.Marshal(policy)
	if err != nil {
		t.Fatal(err)
	}
	got, err := DecodeLinuxBrokerPolicy(data)
	if err != nil || !reflect.DeepEqual(got, policy) || got.Endpoint().ControllerUID != 31002 {
		t.Fatalf("service policy changed: %+v %v", got, err)
	}
	for _, raw := range []string{
		string(data) + "{}",
		strings.Replace(string(data), `"version":1`, `"version":1,"Version":1`, 1),
		strings.Replace(string(data), `"BrokerUID":31001`, `"BrokerUID":31001,"brokeruid":31001`, 1),
		strings.Replace(string(data), `"version":1`, `"version":1,"unapproved":true`, 1),
		strings.Replace(string(data), `"socket":`, `"ſocket":"/run/codemcp/foreign/socket","socket":`, 1),
		strings.Replace(string(data), `"grant_key_file":`, `"grant_Key_file":"/foreign/key","grant_key_file":`, 1),
		"null", "[]", strings.Repeat(" ", LinuxBrokerPolicyMaxBytes+1),
		strings.Replace(string(data), "operator with space", "operator"+string([]byte{0xff}), 1),
	} {
		if _, err := DecodeLinuxBrokerPolicy([]byte(raw)); !errors.Is(err, ErrBrokerPolicy) {
			t.Fatalf("ambiguous policy accepted: %q: %v", raw, err)
		}
	}
}

func TestBrokerPolicyRejectsPrivilegeAndScopeDrift(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for name, mutate := range map[string]func(*LinuxBrokerPolicy){
		"root":                     func(p *LinuxBrokerPolicy) { p.BrokerUID = 0 },
		"same principal":           func(p *LinuxBrokerPolicy) { p.ControllerUID = p.BrokerUID },
		"reserved group":           func(p *LinuxBrokerPolicy) { p.SocketGID = ^uint32(0) },
		"foreign worker authority": func(p *LinuxBrokerPolicy) { p.Worker.Config.ControllerUID++ },
		"controller socket group":  func(p *LinuxBrokerPolicy) { p.SocketGID = p.Worker.Config.ControllerGID },
		"operator replay":          func(p *LinuxBrokerPolicy) { p.Worker.NonceDir = "/home/operator with space/.cm" },
		"writable policy":          func(p *LinuxBrokerPolicy) { p.Worker.NonceDir = filepath.Dir(LinuxBrokerPolicyPath) },
		"key in staging":           func(p *LinuxBrokerPolicy) { p.Worker.GrantKeyFile = p.Worker.Config.StagingParent + "/key" },
		"helper in leases":         func(p *LinuxBrokerPolicy) { p.Worker.HelperSocket = p.Worker.Config.LeaseDir + "/helper" },
		"unbound supervisor":       func(p *LinuxBrokerPolicy) { p.Worker.SupervisorID = "invalid" },
		"missing journal":          func(p *LinuxBrokerPolicy) { p.Worker.Config.LeaseDir = "" },
		"noncanonical endpoint":    func(p *LinuxBrokerPolicy) { p.Socket += "/../broker.sock" },
	} {
		t.Run(name, func(t *testing.T) {
			policy := brokerPolicyFixture()
			mutate(&policy)
			if policy.Validate() == nil {
				t.Fatal("unsafe service policy accepted")
			}
		})
	}
}

func TestBrokerPolicyReaderPinsTrustedDirectoriesAndFile(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, attack := range []string{"valid", "symlink", "hardlink", "writable_file", "writable_parent", "wrong_owner", "fifo"} {
		t.Run(attack, func(t *testing.T) {
			root := t.TempDir()
			dir := filepath.Join(root, "etc", "codemcp", "credential-broker")
			if err := os.MkdirAll(dir, 0755); err != nil {
				t.Fatal(err)
			}
			data, _ := json.Marshal(brokerPolicyFixture())
			file := filepath.Join(dir, "service.json")
			if err := os.WriteFile(file, data, 0644); err != nil {
				t.Fatal(err)
			}
			uid, gid := uint32(os.Getuid()), uint32(os.Getgid())
			switch attack {
			case "symlink", "hardlink", "fifo":
				original := filepath.Join(root, "original")
				if err := os.Rename(file, original); err != nil {
					t.Fatal(err)
				}
				var err error
				switch attack {
				case "symlink":
					err = os.Symlink(original, file)
				case "hardlink":
					err = os.Link(original, file)
				case "fifo":
					err = unix.Mkfifo(file, 0644)
				}
				if err != nil {
					t.Fatal(err)
				}
			case "writable_file":
				if err := os.Chmod(file, 0666); err != nil {
					t.Fatal(err)
				}
			case "writable_parent":
				if err := os.Chmod(dir, 0777); err != nil {
					t.Fatal(err)
				}
			case "wrong_owner":
				uid++
			}
			fd, err := unix.Open(root, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
			if err != nil {
				t.Fatal(err)
			}
			defer unix.Close(fd)
			got, err := readLinuxBrokerPolicyAt(fd, "etc/codemcp/credential-broker/service.json", uid, gid)
			if attack == "valid" {
				if err != nil || got.Worker == nil {
					t.Fatalf("trusted policy rejected: %v", err)
				}
			} else if !errors.Is(err, ErrBrokerPolicy) {
				t.Fatalf("unsafe rooted file accepted: %v", err)
			}
		})
	}
}
