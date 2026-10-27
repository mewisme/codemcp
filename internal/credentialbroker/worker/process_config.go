package worker

import (
	"slices"
	"strings"
)

type LinuxProcessSupervisorConfig struct {
	StateDirectory string   `json:"state_directory"`
	CgroupRoot     string   `json:"cgroup_root"`
	MaxProcesses   uint64   `json:"max_processes"`
	MaxMemoryBytes uint64   `json:"max_memory_bytes"`
	WorkspaceRoots []string `json:"workspace_roots"`
}

func (cfg LinuxProcessSupervisorConfig) Validate() error {
	if !canonicalPath(cfg.StateDirectory) || cfg.StateDirectory == "/" ||
		!canonicalPath(cfg.CgroupRoot) || !strings.HasPrefix(cfg.CgroupRoot, "/sys/fs/cgroup/") ||
		pathsOverlap(cfg.StateDirectory, cfg.CgroupRoot) || cfg.MaxProcesses == 0 || cfg.MaxProcesses > 4096 ||
		cfg.MaxMemoryBytes < 64<<20 || cfg.MaxMemoryBytes > 1<<40 || len(cfg.WorkspaceRoots) == 0 || len(cfg.WorkspaceRoots) > 64 {
		return ErrUnsafePath
	}
	for i, root := range cfg.WorkspaceRoots {
		if !canonicalPath(root) || root == "/" || pathsOverlap(root, cfg.StateDirectory) || pathsOverlap(root, cfg.CgroupRoot) {
			return ErrUnsafePath
		}
		for _, previous := range cfg.WorkspaceRoots[:i] {
			if pathsOverlap(root, previous) {
				return ErrUnsafePath
			}
		}
	}
	return nil
}

func (cfg LinuxProcessSupervisorConfig) Equal(other LinuxProcessSupervisorConfig) bool {
	return cfg.StateDirectory == other.StateDirectory && cfg.CgroupRoot == other.CgroupRoot &&
		cfg.MaxProcesses == other.MaxProcesses && cfg.MaxMemoryBytes == other.MaxMemoryBytes && slices.Equal(cfg.WorkspaceRoots, other.WorkspaceRoots)
}

func (cfg LinuxProcessSupervisorConfig) Clone() LinuxProcessSupervisorConfig {
	cfg.WorkspaceRoots = slices.Clone(cfg.WorkspaceRoots)
	return cfg
}
