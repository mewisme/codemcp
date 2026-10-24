package config

import (
	"errors"
	"sync"
)

var ErrRuntimeStoreUnavailable = errors.New("runtime config store unavailable")

type RuntimeStore struct {
	mu    sync.RWMutex
	value Config
}

func NewRuntimeStore(value Config) *RuntimeStore {
	return &RuntimeStore{value: cloneConfig(value)}
}

func (s *RuntimeStore) Snapshot() Config {
	if s == nil {
		return Config{}
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return cloneConfig(s.value)
}

func (s *RuntimeStore) Update(update func(Config) (Config, error)) (Config, error) {
	if s == nil {
		return Config{}, ErrRuntimeStoreUnavailable
	}
	if update == nil {
		return Config{}, errors.New("runtime config update is required")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	current := cloneConfig(s.value)
	next, err := update(current)
	if err != nil {
		return current, err
	}
	s.value = cloneConfig(next)
	return cloneConfig(s.value), nil
}

func cloneConfig(value Config) Config {
	if value.HTTP.Exposure.Interfaces != nil {
		value.HTTP.Exposure.Interfaces = append([]string{}, value.HTTP.Exposure.Interfaces...)
	}
	if value.Permissions.AllowDirs != nil {
		value.Permissions.AllowDirs = append([]string{}, value.Permissions.AllowDirs...)
	}
	value.Shell = cloneShellConfig(value.Shell)
	return value
}

func cloneShellConfig(value ShellConfig) ShellConfig {
	if value.Path != nil {
		value.Path = append([]string{}, value.Path...)
	}
	value.Environment = cloneShellEnvironment(value.Environment)
	if value.Workspaces != nil {
		workspaces := make(map[string]ShellWorkspaceOverlay, len(value.Workspaces))
		for id, overlay := range value.Workspaces {
			workspaces[id] = ShellWorkspaceOverlay{
				Path: append([]string(nil), overlay.Path...), Execution: overlay.Execution,
				Environment: cloneShellEnvironment(overlay.Environment),
			}
		}
		value.Workspaces = workspaces
	}
	return value
}

func cloneShellEnvironment(value ShellEnvironmentConfig) ShellEnvironmentConfig {
	if value.Names != nil {
		value.Names = append([]string{}, value.Names...)
	}
	if value.Unset != nil {
		value.Unset = append([]string{}, value.Unset...)
	}
	if value.PathPrepend != nil {
		value.PathPrepend = append([]string{}, value.PathPrepend...)
	}
	if value.PathAppend != nil {
		value.PathAppend = append([]string{}, value.PathAppend...)
	}
	if value.Set != nil {
		set := make(map[string]string, len(value.Set))
		for name, template := range value.Set {
			set[name] = template
		}
		value.Set = set
	}
	return value
}
