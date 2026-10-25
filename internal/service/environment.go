package service

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"

	"go.mewis.me/codemcp/internal/configformat"
	tracepkg "go.mewis.me/codemcp/internal/trace"
)

const environmentVersion = 1

type EnvironmentSnapshot struct {
	Version int               `json:"version"`
	Values  map[string]string `json:"values"`
}

func CaptureEnvironment(account Account, extraPath []string) EnvironmentSnapshot {
	values := map[string]string{}
	for _, key := range []string{"SHELL", "COMSPEC", "PATHEXT", "LANG", "TERM", "TMPDIR", "TEMP", "TMP"} {
		if value := strings.TrimSpace(os.Getenv(key)); value != "" {
			values[key] = value
		}
	}
	// A WSL distro name is stable host identity, not a session-scoped interop
	// handle. systemd user managers do not inherit it from interactive shells,
	// but Desktop target IDs must agree across CLI inspect and the service.
	if runtime.GOOS == "linux" {
		if distro := strings.TrimSpace(os.Getenv("WSL_DISTRO_NAME")); distro != "" {
			values["WSL_DISTRO_NAME"] = distro
		}
	}
	for _, entry := range os.Environ() {
		key, value, ok := strings.Cut(entry, "=")
		if ok && strings.HasPrefix(key, "LC_") && value != "" {
			values[key] = value
		}
	}
	path := mergeExecutablePath(extraPath, filepath.SplitList(os.Getenv("PATH")))
	if len(path) > 0 {
		values["PATH"] = strings.Join(path, string(os.PathListSeparator))
	}
	if runtime.GOOS == "windows" {
		values["USERPROFILE"] = account.HomeDir
		values["USERNAME"] = account.Username
	} else {
		values["HOME"] = account.HomeDir
		values["USER"] = account.Username
		values["LOGNAME"] = account.Username
	}
	return EnvironmentSnapshot{Version: environmentVersion, Values: values}
}

func SaveEnvironment(configRoot string, snapshot EnvironmentSnapshot) (string, error) {
	return saveEnvironmentObserver(nil, configRoot, snapshot)
}

func SaveEnvironmentContext(ctx context.Context, configRoot string, snapshot EnvironmentSnapshot) (string, error) {
	return saveEnvironmentObserver(tracepkg.ObserverFromContext(ctx), configRoot, snapshot)
}

func saveEnvironmentObserver(observer tracepkg.Observer, configRoot string, snapshot EnvironmentSnapshot) (string, error) {
	path := EnvironmentPath(configRoot)
	span := tracepkg.StartObserver(observer, "SERVICE", "service.environment.persist", "Persisting managed service environment snapshot", tracepkg.String("path", path), tracepkg.Int("variable_count", len(snapshot.Values)), tracepkg.Bool("atomic", true))
	if snapshot.Version != environmentVersion || snapshot.Values == nil {
		err := errors.New("invalid managed environment snapshot")
		span.FailMessage("Managed service environment snapshot validation failed", err)
		return "", err
	}
	data, err := json.MarshalIndent(snapshot, "", "  ")
	if err != nil {
		span.FailMessage("Managed service environment snapshot encoding failed", err)
		return "", err
	}
	data = append(data, '\n')
	if err := writeManagedEnvironment(configRoot, data, nil); err != nil {
		span.FailMessage("Managed service environment snapshot persistence failed", err, tracepkg.Int64("bytes", int64(len(data))))
		return "", err
	}
	hash := environmentHash(data)
	span.EndMessage("Managed service environment snapshot persisted", tracepkg.String("path", path), tracepkg.String("environment_hash", hash), tracepkg.Int("variable_count", len(snapshot.Values)), tracepkg.Int64("bytes", int64(len(data))), tracepkg.Bool("atomic", true))
	return hash, nil
}

func LoadEnvironment(configRoot, expectedHash string) (EnvironmentSnapshot, error) {
	root, err := openManagedEnvironmentRoot(configRoot, false)
	if err != nil {
		return EnvironmentSnapshot{}, fmt.Errorf("read managed environment: %w", err)
	}
	defer root.close()
	if err := root.checkFile(); err != nil {
		return EnvironmentSnapshot{}, fmt.Errorf("read managed environment: %w", err)
	}
	file, err := root.runtime.Open("environment.json")
	if err != nil {
		return EnvironmentSnapshot{}, fmt.Errorf("read managed environment: %w", err)
	}
	info, statErr := file.Stat()
	if statErr == nil && !info.Mode().IsRegular() {
		statErr = errors.New("managed environment is not a regular file")
	}
	var data []byte
	if statErr == nil {
		data, err = io.ReadAll(file)
	}
	closeErr := file.Close()
	if statErr != nil {
		return EnvironmentSnapshot{}, fmt.Errorf("read managed environment: %w", statErr)
	}
	if err != nil {
		return EnvironmentSnapshot{}, fmt.Errorf("read managed environment: %w", err)
	}
	if closeErr != nil {
		return EnvironmentSnapshot{}, fmt.Errorf("read managed environment: %w", closeErr)
	}
	if err := root.check(); err != nil {
		return EnvironmentSnapshot{}, fmt.Errorf("read managed environment: %w", err)
	}
	current, err := root.runtime.Lstat("environment.json")
	if err != nil || !current.Mode().IsRegular() || !os.SameFile(info, current) {
		return EnvironmentSnapshot{}, errors.New("managed environment changed while reading")
	}
	if expectedHash != "" && environmentHash(data) != expectedHash {
		return EnvironmentSnapshot{}, errors.New("managed environment snapshot does not match service definition; run cm up again")
	}
	var snapshot EnvironmentSnapshot
	if err := json.Unmarshal(data, &snapshot); err != nil {
		return EnvironmentSnapshot{}, fmt.Errorf("decode managed environment: %w", err)
	}
	if snapshot.Version != environmentVersion || snapshot.Values == nil {
		return EnvironmentSnapshot{}, errors.New("unsupported managed environment snapshot")
	}
	return snapshot, nil
}

type managedEnvironmentRoot struct {
	path     string
	accepted os.FileInfo
	root     *os.Root
	runtime  *os.Root
}

func openManagedEnvironmentRoot(configRoot string, create bool) (_ *managedEnvironmentRoot, err error) {
	if strings.TrimSpace(configRoot) == "" {
		return nil, errors.New("managed environment config root is required")
	}
	configRoot = filepath.Clean(configRoot)
	root, selected, err := configformat.OpenSelectedRoot(configRoot)
	if err != nil {
		return nil, fmt.Errorf("verify selected managed environment root: %w", err)
	}
	var accepted os.FileInfo
	if selected {
		accepted, err = root.Stat(".")
	} else {
		accepted, err = os.Stat(configRoot)
		if err == nil && accepted.IsDir() {
			root, err = os.OpenRoot(configRoot)
		}
	}
	if err != nil {
		if root != nil {
			_ = root.Close()
		}
		return nil, err
	}
	if !accepted.IsDir() {
		if root != nil {
			_ = root.Close()
		}
		return nil, errors.New("managed environment config root is not a directory")
	}
	result := &managedEnvironmentRoot{path: configRoot, accepted: accepted, root: root}
	defer func() {
		if err != nil {
			result.close()
		}
	}()
	if err = result.check(); err != nil {
		return nil, err
	}
	info, statErr := root.Lstat("runtime")
	if errors.Is(statErr, os.ErrNotExist) && create {
		if err = root.Mkdir("runtime", 0700); err != nil {
			return nil, err
		}
	} else if statErr != nil {
		return nil, statErr
	} else if !info.IsDir() {
		return nil, errors.New("managed environment runtime is not a real directory")
	}
	result.runtime, err = root.OpenRoot("runtime")
	if err != nil {
		return nil, err
	}
	if err = result.check(); err != nil {
		return nil, err
	}
	return result, nil
}

func (r *managedEnvironmentRoot) close() {
	if r.runtime != nil {
		_ = r.runtime.Close()
	}
	_ = r.root.Close()
}

func (r *managedEnvironmentRoot) check() error {
	opened, err := r.root.Stat(".")
	if err != nil {
		return err
	}
	current, err := os.Stat(r.path)
	if err != nil {
		return err
	}
	if !current.IsDir() || !os.SameFile(r.accepted, opened) || !os.SameFile(opened, current) {
		return errors.New("managed environment config root identity changed")
	}
	if r.runtime != nil {
		opened, err = r.runtime.Stat(".")
		if err != nil {
			return err
		}
		current, err = r.root.Lstat("runtime")
		if err != nil {
			return err
		}
		if !current.IsDir() || !os.SameFile(opened, current) {
			return errors.New("managed environment runtime directory changed or is a symlink")
		}
	}
	return nil
}

func (r *managedEnvironmentRoot) checkFile() error {
	if err := r.check(); err != nil {
		return err
	}
	info, err := r.runtime.Lstat("environment.json")
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("managed environment snapshot is not a regular file")
	}
	return nil
}

func writeManagedEnvironment(configRoot string, data []byte, beforeReplace func()) error {
	root, err := openManagedEnvironmentRoot(configRoot, true)
	if err != nil {
		return err
	}
	defer root.close()
	if err := root.checkFile(); err != nil {
		return err
	}
	file, temp, err := createStagedTemporaryFile(root.runtime, ".", ".cm-environment-", 0600)
	if err != nil {
		return err
	}
	defer root.runtime.Remove(temp)
	if err := file.Chmod(0600); err != nil {
		_ = file.Close()
		return err
	}
	if _, err := file.Write(data); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	if beforeReplace != nil {
		beforeReplace()
	}
	if err := root.checkFile(); err != nil {
		return err
	}
	if err := root.runtime.Rename(temp, "environment.json"); err != nil {
		return err
	}
	return root.checkFile()
}

func ApplyEnvironment(snapshot EnvironmentSnapshot) error {
	keys := make([]string, 0, len(snapshot.Values))
	for key := range snapshot.Values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		if err := os.Setenv(key, snapshot.Values[key]); err != nil {
			return fmt.Errorf("set managed environment %s: %w", key, err)
		}
	}
	return nil
}

func EnvironmentPath(configRoot string) string {
	return filepath.Join(configRoot, "runtime", "environment.json")
}

func environmentHash(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func mergeExecutablePath(groups ...[]string) []string {
	seen := map[string]bool{}
	result := []string{}
	for _, group := range groups {
		for _, value := range group {
			value = strings.TrimSpace(value)
			if value == "" {
				continue
			}
			value = filepath.Clean(value)
			key := value
			if runtime.GOOS == "windows" {
				key = strings.ToLower(key)
			}
			if seen[key] {
				continue
			}
			seen[key] = true
			result = append(result, value)
		}
	}
	return result
}
