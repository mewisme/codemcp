package tools

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
)

type filesystemVersion struct {
	info   os.FileInfo
	exists bool
	digest string
}

func captureFilesystemVersion(path string) (filesystemVersion, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return filesystemVersion{}, nil
	}
	if err != nil {
		return filesystemVersion{}, err
	}
	version := filesystemVersion{info: info, exists: true}
	if info.Mode().IsRegular() {
		file, err := os.Open(path)
		if err != nil {
			return filesystemVersion{}, err
		}
		defer file.Close()
		hash := sha256.New()
		if _, err := io.Copy(hash, file); err != nil {
			return filesystemVersion{}, err
		}
		version.digest = hex.EncodeToString(hash.Sum(nil))
	}
	return version, nil
}

func verifyFilesystemVersion(path string, before filesystemVersion) error {
	after, err := captureFilesystemVersion(path)
	if err != nil {
		return err
	}
	if before.exists != after.exists || before.exists && (!os.SameFile(before.info, after.info) || before.info.Size() != after.info.Size() || !before.info.ModTime().Equal(after.info.ModTime()) || before.digest != after.digest) {
		return fmt.Errorf("filesystem conflict: %s changed concurrently", path)
	}
	return nil
}

func (v filesystemVersion) revision() string {
	if !v.exists {
		return "absent"
	}
	if v.digest == "" {
		return "nonregular"
	}
	return "sha256:" + v.digest
}

func expectedFilesystemRevision(args map[string]any, path string) error {
	expected, present := args["expected_revision"]
	if !present {
		return nil
	}
	value, ok := expected.(string)
	if !ok || value == "" {
		return errors.New("expected_revision must be a nonempty string")
	}
	current, err := captureFilesystemVersion(path)
	if err != nil {
		return err
	}
	if current.revision() != value {
		return fmt.Errorf("filesystem conflict: %s expected revision %q, current %q", path, value, current.revision())
	}
	return nil
}

type filesystemPathLock struct {
	mu   sync.RWMutex
	refs int
}

var filesystemLocks = struct {
	sync.Mutex
	paths map[string]*filesystemPathLock
}{paths: make(map[string]*filesystemPathLock)}

func lockFilesystemPaths(paths ...string) func() {
	return acquireFilesystemPaths(false, paths...)
}

func readLockFilesystemPaths(paths ...string) func() {
	return acquireFilesystemPaths(true, paths...)
}

func acquireFilesystemPaths(readOnly bool, paths ...string) func() {
	modes := make(map[string]bool)
	for _, path := range paths {
		path = filepath.Clean(path)
		if runtime.GOOS == "windows" {
			path = strings.ToLower(path)
		}
		modes[path] = modes[path] || !readOnly
		for parent := filepath.Dir(path); parent != path; {
			if _, exists := modes[parent]; !exists {
				modes[parent] = false
			}
			next := filepath.Dir(parent)
			if next == parent {
				break
			}
			parent = next
		}
	}
	ordered := make([]string, 0, len(modes))
	for key := range modes {
		ordered = append(ordered, key)
	}
	sort.Strings(ordered)
	locks := make([]*filesystemPathLock, len(ordered))
	filesystemLocks.Lock()
	for i, key := range ordered {
		lock := filesystemLocks.paths[key]
		if lock == nil {
			lock = &filesystemPathLock{}
			filesystemLocks.paths[key] = lock
		}
		lock.refs++
		locks[i] = lock
	}
	filesystemLocks.Unlock()
	for i, lock := range locks {
		if modes[ordered[i]] {
			lock.mu.Lock()
		} else {
			lock.mu.RLock()
		}
	}
	return func() {
		for i := len(locks) - 1; i >= 0; i-- {
			if modes[ordered[i]] {
				locks[i].mu.Unlock()
			} else {
				locks[i].mu.RUnlock()
			}
		}
		filesystemLocks.Lock()
		for i, key := range ordered {
			locks[i].refs--
			if locks[i].refs == 0 {
				delete(filesystemLocks.paths, key)
			}
		}
		filesystemLocks.Unlock()
	}
}
