package service

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

type installedConfigRootOwner struct {
	id         string
	scope      Scope
	configRoot string
}

func CheckInstalledConfigRootOwnership(spec Spec) error {
	if spec.ID == "" || spec.ConfigRoot == "" || !filepath.IsAbs(spec.ConfigRoot) || spec.ID != ID(spec.ConfigRoot, spec.Scope) {
		return errors.New("invalid managed service identity for config root ownership check")
	}
	return checkInstalledConfigRootOwnership(spec)
}

func verifyInstalledConfigRootOwner(spec Spec, owner installedConfigRootOwner) error {
	if owner.id == "" || owner.configRoot == "" || !filepath.IsAbs(owner.configRoot) {
		return errors.New("installed managed service has an invalid config root identity")
	}
	if owner.scope != ScopeUser && owner.scope != ScopeSystem {
		return errors.New("installed managed service has an invalid scope")
	}
	wantID := ID(owner.configRoot, owner.scope)
	if owner.id != wantID {
		return fmt.Errorf("installed managed service %s has an inconsistent config root identity", owner.id)
	}
	if owner.id == spec.ID && owner.scope == spec.Scope {
		if filepath.Clean(owner.configRoot) != filepath.Clean(spec.ConfigRoot) {
			return fmt.Errorf("installed managed service %s references a different config root; refusing automatic replacement", owner.id)
		}
		return nil
	}
	requested, err := os.Stat(spec.ConfigRoot)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	installed, err := os.Stat(owner.configRoot)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !requested.IsDir() || !installed.IsDir() {
		return errors.New("managed config root is not a directory")
	}
	if os.SameFile(requested, installed) {
		return fmt.Errorf("config root is already owned by installed managed service %s (%s) using %s; use the original --config-dir instead of creating a second service", owner.id, owner.scope, owner.configRoot)
	}
	return nil
}
