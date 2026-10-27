//go:build linux

package worker

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

const (
	LinuxHelperPolicyVersion   = 1
	LinuxHelperPolicyMaxBytes  = 16 << 10
	LinuxHelperPolicyPath      = "/etc/codemcp/worker-helper/service.json"
	LinuxHelperSocketDirectory = "/run/codemcp/worker-helper"
	LinuxHelperReplayDirectory = "/var/lib/codemcp/worker-helper-replay"
	LinuxHelperCapabilitySet   = "CAP_CHOWN CAP_DAC_OVERRIDE CAP_FOWNER CAP_SETGID CAP_SETUID"
	LinuxHelperCapabilityMask  = uint64(1<<unix.CAP_CHOWN | 1<<unix.CAP_DAC_OVERRIDE | 1<<unix.CAP_FOWNER | 1<<unix.CAP_SETGID | 1<<unix.CAP_SETUID)
)

var ErrHelperPolicy = errors.New("protected worker: operator-rooted helper policy is invalid")

type LinuxHelperPolicy struct {
	Version  int                           `json:"version"`
	Config   Config                        `json:"worker"`
	Socket   string                        `json:"socket"`
	KeyFile  string                        `json:"key_file"`
	NonceDir string                        `json:"nonce_dir"`
	Process  *LinuxProcessSupervisorConfig `json:"process,omitempty"`
}

func DecodeLinuxHelperPolicy(data []byte) (LinuxHelperPolicy, error) {
	var p LinuxHelperPolicy
	if len(data) == 0 || len(data) > LinuxHelperPolicyMaxBytes || bytes.IndexByte(data, 0) >= 0 {
		return p, ErrHelperPolicy
	}
	check := json.NewDecoder(bytes.NewReader(data))
	if err := rejectDuplicateHelperKeys(check, 0); err != nil {
		return p, ErrHelperPolicy
	}
	var extra any
	if err := check.Decode(&extra); !errors.Is(err, io.EOF) {
		return p, ErrHelperPolicy
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&p); err != nil || p.Validate() != nil {
		return LinuxHelperPolicy{}, ErrHelperPolicy
	}
	return p, nil
}

func (p LinuxHelperPolicy) Validate() error {
	if p.Version != LinuxHelperPolicyVersion || p.Config.BrokerUID == p.Config.ControllerUID ||
		p.Config.BrokerGID == p.Config.ControllerGID || p.Config.LeaseDir == "" ||
		validateConfigPaths(p.Config) != nil || len(p.Config.OperatorConfigRoots) > 32 ||
		!canonicalPath(p.Socket) || filepath.Dir(p.Socket) != LinuxHelperSocketDirectory || len(p.Socket) > 100 ||
		!canonicalPath(p.KeyFile) || !strings.HasPrefix(p.KeyFile, "/etc/codemcp/worker-helper-key/") ||
		p.NonceDir != LinuxHelperReplayDirectory {
		return ErrHelperPolicy
	}
	for _, id := range []uint32{p.Config.BrokerUID, p.Config.BrokerGID, p.Config.ControllerUID, p.Config.ControllerGID} {
		if id == 0 || id == ^uint32(0) {
			return ErrHelperPolicy
		}
	}
	paths := []string{p.Socket, p.KeyFile, p.NonceDir, p.Config.StagingParent, p.Config.LeaseDir}
	paths = append(paths, p.Config.OperatorConfigRoots...)
	for i, path := range paths {
		for _, next := range paths[i+1:] {
			if pathsOverlap(path, next) {
				return ErrHelperPolicy
			}
		}
	}
	if p.Process != nil {
		cfg := p.Process
		if cfg.Validate() != nil {
			return ErrHelperPolicy
		}
		protectedPaths := append([]string{LinuxHelperPolicyPath, filepath.Dir(LinuxHelperPolicyPath),
			LinuxBrokerPolicyPath, filepath.Dir(LinuxBrokerPolicyPath)}, paths...)
		for _, protected := range protectedPaths {
			if pathsOverlap(cfg.CgroupRoot, protected) || pathsOverlap(cfg.StateDirectory, protected) {
				return ErrHelperPolicy
			}
			for _, root := range cfg.WorkspaceRoots {
				if pathsOverlap(root, protected) {
					return ErrHelperPolicy
				}
			}
		}
	}
	return nil
}
