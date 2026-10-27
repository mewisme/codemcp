package macipc

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"strings"
	"unicode/utf8"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

const BrokerPolicyVersion = 1
const BrokerPolicyPath = "/Library/Application Support/CodeMCP/broker-service.json"
const BrokerPolicyMaxBytes = 16 << 10
const BrokerPlistPath = "/Library/LaunchDaemons/me.mewis.codemcp.broker.plist"
const BrokerExecutablePath = "/Library/PrivilegedHelperTools/me.mewis.codemcp.broker"
const BrokerLaunchdLabel = "me.mewis.codemcp.broker"
const BrokerAccountName = "_codemcp_broker"

type BrokerPolicy struct {
	Version            int                             `json:"version"`
	SocketPath         string                          `json:"socket_path"`
	BrokerUID          uint32                          `json:"broker_uid"`
	BrokerGID          uint32                          `json:"broker_gid"`
	ControllerUID      uint32                          `json:"controller_uid"`
	ControllerGID      uint32                          `json:"controller_gid"`
	WorkerUID          uint32                          `json:"worker_uid"`
	SocketGID          uint32                          `json:"socket_gid"`
	AuthKeyPath        string                          `json:"auth_key_path"`
	NonceDir           string                          `json:"nonce_dir"`
	BrokerImageSHA256  string                          `json:"broker_image_sha256"`
	HelperPolicySHA256 string                          `json:"helper_policy_sha256"`
	Scope              credentialbroker.OperationScope `json:"scope"`
	Worker             *BrokerWorkerPolicy             `json:"worker,omitempty"`
}

type BrokerWorkerPolicy struct {
	GrantKeyPath string `json:"grant_key_path"`
	NonceDir     string `json:"nonce_dir"`
}

func validBrokerDigest(value string) bool {
	return len(value) == 64 && strings.Trim(value, "0123456789abcdef") == ""
}

func (p BrokerPolicy) Validate() error {
	if p.Version != BrokerPolicyVersion || !canonical(p.SocketPath) || len(p.SocketPath) > 100 ||
		!strings.HasPrefix(p.SocketPath, "/private/run/codemcp/") ||
		!canonical(p.AuthKeyPath) || !canonical(p.NonceDir) || !strings.HasPrefix(p.NonceDir, "/private/var/db/") ||
		!validBrokerDigest(p.BrokerImageSHA256) || !validBrokerDigest(p.HelperPolicySHA256) ||
		p.BrokerUID == p.ControllerUID || p.BrokerUID == p.WorkerUID || p.ControllerUID == p.WorkerUID ||
		p.BrokerGID == p.ControllerGID || p.SocketGID == p.BrokerGID || p.SocketGID == p.ControllerGID {
		return ErrPolicy
	}
	for _, id := range []uint32{p.BrokerUID, p.BrokerGID, p.ControllerUID, p.ControllerGID, p.WorkerUID, p.SocketGID} {
		if id == 0 || id > 1<<31-1 {
			return ErrPolicy
		}
	}
	for _, value := range []string{p.Scope.Domain, p.Scope.Account, p.Scope.Name} {
		if !token(value) {
			return ErrPolicy
		}
	}
	paths := []string{p.SocketPath, p.AuthKeyPath, p.NonceDir, BrokerPolicyPath, InstalledPolicyPath, BrokerExecutablePath, BrokerPlistPath}
	if p.Worker != nil {
		if !canonical(p.Worker.GrantKeyPath) || !canonical(p.Worker.NonceDir) || !strings.HasPrefix(p.Worker.NonceDir, "/private/var/db/") {
			return ErrPolicy
		}
		paths = append(paths, p.Worker.GrantKeyPath, p.Worker.NonceDir)
	}
	for i, path := range paths {
		for _, other := range paths[i+1:] {
			if overlapsPath(path, other) {
				return ErrPolicy
			}
		}
	}
	return nil
}

func DecodeBrokerPolicy(data []byte) (BrokerPolicy, error) {
	var p BrokerPolicy
	if len(data) == 0 || len(data) > BrokerPolicyMaxBytes || !utf8.Valid(data) {
		return p, ErrPolicy
	}
	check := json.NewDecoder(bytes.NewReader(data))
	if scanJSON(check, 0) != nil {
		return p, ErrPolicy
	}
	if _, err := check.Token(); err != io.EOF {
		return p, ErrPolicy
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(data, &fields) != nil {
		return p, ErrPolicy
	}
	expected := []string{"version", "socket_path", "broker_uid", "broker_gid",
		"controller_uid", "controller_gid", "worker_uid", "socket_gid", "auth_key_path", "nonce_dir", "broker_image_sha256",
		"helper_policy_sha256", "scope"}
	if _, ok := fields["worker"]; ok {
		expected = append(expected, "worker")
	}
	if !exactFields(fields, expected) {
		return p, ErrPolicy
	}
	var scope map[string]json.RawMessage
	if json.Unmarshal(fields["scope"], &scope) != nil || !exactFields(scope, []string{"domain", "account", "name"}) {
		return p, ErrPolicy
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&p) != nil || p.Validate() != nil {
		return BrokerPolicy{}, ErrPolicy
	}
	return p, nil
}

func (p BrokerPolicy) Endpoint() credentialbroker.Config {
	return credentialbroker.Config{SocketPath: p.SocketPath, BrokerUID: int(p.BrokerUID), ControllerUID: int(p.ControllerUID), SocketGID: int(p.SocketGID)}
}

func BrokerPolicyDigest(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func BrokerPolicyMatchesHelper(p BrokerPolicy, helper Config) bool {
	if p.Validate() != nil || !validConfig(helper) || helper.ControllerUID != p.BrokerUID ||
		helper.WorkerUID != p.WorkerUID || helper.SocketGID != p.BrokerGID {
		return false
	}
	if (p.Worker == nil) != (helper.Worker == nil) {
		return false
	}
	if p.Worker != nil {
		w := helper.Worker.Config
		if w.BrokerUID != p.BrokerUID || w.BrokerGID != p.BrokerGID || w.ControllerUID != p.ControllerUID || w.ControllerGID != p.ControllerGID || helper.Worker.WorkerGID == p.SocketGID {
			return false
		}
		for _, root := range append(append([]string{w.StagingParent, w.LeaseDir}, w.OperatorConfigRoots...), helper.Worker.WorkspaceRoots...) {
			for _, path := range []string{p.Worker.GrantKeyPath, p.Worker.NonceDir, p.AuthKeyPath, p.NonceDir, p.SocketPath} {
				if overlapsPath(root, path) {
					return false
				}
			}
		}
		for _, path := range []string{helper.Worker.GrantKeyPath, helper.Worker.GrantNonceDir, helper.ControllerKeyPath, helper.HelperKeyPath, helper.ReplayDir} {
			if overlapsPath(path, p.Worker.GrantKeyPath) || overlapsPath(path, p.Worker.NonceDir) {
				return false
			}
		}
	}
	for _, root := range []string{helper.Scope.WorkspaceRoot, helper.Scope.Root} {
		for _, path := range []string{p.NonceDir, p.AuthKeyPath, p.SocketPath, BrokerPolicyPath, InstalledPolicyPath, BrokerExecutablePath, BrokerPlistPath} {
			if overlapsPath(root, path) {
				return false
			}
		}
	}
	return true
}
