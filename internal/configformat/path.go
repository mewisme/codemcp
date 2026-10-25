package configformat

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
)

const (
	EnvConfigDir = "CM_CONFIG_DIR"
	rootMarker   = ".cm-root"
)

var rootOverride struct {
	sync.RWMutex
	path       string
	physical   string
	anchor     *os.Root
	anchorPath string
	missing    []string
}

type Source struct {
	Path   string
	Format Format
	Ext    string
	Exists bool
}

func RootPath() string {
	rootOverride.RLock()
	override := rootOverride.path
	rootOverride.RUnlock()
	if override != "" {
		return override
	}
	if configured := strings.TrimSpace(os.Getenv(EnvConfigDir)); configured != "" {
		if absolute, err := filepath.Abs(configured); err == nil {
			return filepath.Clean(absolute)
		}
		return ""
	}
	return DefaultRootPath()
}

func DefaultRootPath() string {
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) {
		return ""
	}
	return filepath.Join(home, ".cm")
}

func SetRootPath(path string) error {
	path = strings.TrimSpace(path)
	if path == "" {
		rootOverride.Lock()
		previous := rootOverride.anchor
		rootOverride.path = ""
		rootOverride.physical = ""
		rootOverride.anchor = nil
		rootOverride.anchorPath = ""
		rootOverride.missing = nil
		if previous != nil {
			_ = previous.Close()
		}
		rootOverride.Unlock()
		return nil
	}
	absolute, err := filepath.Abs(path)
	if err != nil {
		return fmt.Errorf("resolve config directory: %w", err)
	}
	clean := filepath.Clean(absolute)
	volume := filepath.VolumeName(clean)
	if clean == string(filepath.Separator) || clean == volume+string(filepath.Separator) {
		return fmt.Errorf("config directory cannot be a filesystem root: %s", clean)
	}
	if home, err := os.UserHomeDir(); err == nil && samePath(clean, home) {
		return fmt.Errorf("config directory cannot be the user home directory: %s", clean)
	}
	if cwd, err := os.Getwd(); err == nil && containsPath(clean, cwd) {
		return fmt.Errorf("config directory cannot contain the current working directory: %s", clean)
	}
	physical, err := resolvePhysicalRoot(clean)
	if err != nil {
		return fmt.Errorf("resolve config directory ancestry: %w", err)
	}
	if home, err := os.UserHomeDir(); err == nil {
		physicalHome, err := resolvePhysicalRoot(home)
		if err != nil {
			return fmt.Errorf("resolve user home directory ancestry: %w", err)
		}
		if samePath(physical, physicalHome) {
			return fmt.Errorf("config directory cannot be the user home directory: %s", clean)
		}
	}
	if cwd, err := os.Getwd(); err == nil {
		physicalCWD, err := resolvePhysicalRoot(cwd)
		if err != nil {
			return fmt.Errorf("resolve current working directory ancestry: %w", err)
		}
		if containsPath(physical, physicalCWD) {
			return fmt.Errorf("config directory cannot contain the current working directory: %s", clean)
		}
	}
	anchor, anchorPath, missing, err := pinRootAncestor(physical)
	if err != nil {
		return fmt.Errorf("pin config directory ancestry: %w", err)
	}
	currentPhysical, err := resolvePhysicalRoot(clean)
	if err != nil || !samePath(currentPhysical, physical) {
		_ = anchor.Close()
		return fmt.Errorf("config directory ancestry changed during selection: %s: %v", clean, err)
	}
	rootOverride.Lock()
	previous := rootOverride.anchor
	rootOverride.path = clean
	rootOverride.physical = physical
	rootOverride.anchor = anchor
	rootOverride.anchorPath = anchorPath
	rootOverride.missing = missing
	if previous != nil {
		_ = previous.Close()
	}
	rootOverride.Unlock()
	return nil
}

func pinRootAncestor(physical string) (*os.Root, string, []string, error) {
	ancestor := physical
	var missing []string
	for {
		info, err := os.Lstat(ancestor)
		if err == nil {
			if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
				return nil, "", nil, fmt.Errorf("config ancestor is not a real directory: %s", ancestor)
			}
			anchor, err := os.OpenRoot(ancestor)
			if err != nil {
				return nil, "", nil, err
			}
			opened, err := anchor.Stat(".")
			if err != nil || !os.SameFile(info, opened) {
				_ = anchor.Close()
				return nil, "", nil, fmt.Errorf("config ancestor changed while opening: %s: %v", ancestor, err)
			}
			return anchor, ancestor, missing, nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return nil, "", nil, err
		}
		parent := filepath.Dir(ancestor)
		if parent == ancestor {
			return nil, "", nil, fmt.Errorf("no existing config ancestor: %s", physical)
		}
		missing = append([]string{filepath.Base(ancestor)}, missing...)
		ancestor = parent
	}
}

func openSelectedRootLocked(create bool) (*os.Root, error) {
	currentPhysical, err := resolvePhysicalRoot(rootOverride.path)
	if err != nil {
		return nil, fmt.Errorf("verify selected config root ancestry: %w", err)
	}
	if !samePath(currentPhysical, rootOverride.physical) {
		return nil, fmt.Errorf("selected config root ancestry changed after selection: %s", rootOverride.path)
	}
	openedAnchor, err := rootOverride.anchor.Stat(".")
	if err != nil {
		return nil, err
	}
	currentAnchor, err := os.Stat(rootOverride.anchorPath)
	if err != nil || !os.SameFile(openedAnchor, currentAnchor) {
		return nil, fmt.Errorf("selected config ancestor identity changed: %s: %v", rootOverride.anchorPath, err)
	}
	if len(rootOverride.missing) > 0 && !create {
		return nil, os.ErrNotExist
	}
	root, err := rootOverride.anchor.OpenRoot(".")
	if err != nil {
		return nil, err
	}
	for _, component := range rootOverride.missing {
		if err := root.Mkdir(component, 0700); err != nil {
			_ = root.Close()
			return nil, fmt.Errorf("create selected config directory %s: %w", component, err)
		}
		info, err := root.Lstat(component)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			_ = root.Close()
			return nil, fmt.Errorf("selected config directory changed after creation: %s: %v", component, err)
		}
		next, err := root.OpenRoot(component)
		if err != nil {
			_ = root.Close()
			return nil, err
		}
		opened, err := next.Stat(".")
		if err != nil || !os.SameFile(info, opened) {
			_ = next.Close()
			_ = root.Close()
			return nil, fmt.Errorf("selected config directory changed while opening: %s: %v", component, err)
		}
		_ = root.Close()
		root = next
	}
	opened, err := root.Stat(".")
	if err != nil {
		_ = root.Close()
		return nil, err
	}
	physical, err := os.Stat(rootOverride.physical)
	if err != nil || !os.SameFile(opened, physical) {
		_ = root.Close()
		return nil, fmt.Errorf("selected config root changed before access: %s: %v", rootOverride.path, err)
	}
	return root, nil
}

func resolvePhysicalRoot(path string) (string, error) {
	missing := []string{}
	for {
		resolved, err := filepath.EvalSymlinks(path)
		if err == nil {
			for i := len(missing) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, missing[i])
			}
			return filepath.Clean(resolved), nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
		if _, statErr := os.Lstat(path); statErr == nil {
			return "", fmt.Errorf("unresolvable config directory ancestor %s: %w", path, err)
		} else if !errors.Is(statErr, os.ErrNotExist) {
			return "", statErr
		}
		parent := filepath.Dir(path)
		if parent == path {
			return "", err
		}
		missing = append(missing, filepath.Base(path))
		path = parent
	}
}

func containsPath(root, target string) bool {
	relative, err := filepath.Rel(filepath.Clean(root), filepath.Clean(target))
	if err != nil {
		return false
	}
	return relative == "." || relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator))
}

func samePath(left, right string) bool {
	leftAbs, leftErr := filepath.Abs(left)
	rightAbs, rightErr := filepath.Abs(right)
	if leftErr != nil || rightErr != nil {
		return false
	}
	leftAbs, rightAbs = filepath.Clean(leftAbs), filepath.Clean(rightAbs)
	if runtime.GOOS == "windows" {
		return strings.EqualFold(leftAbs, rightAbs)
	}
	return leftAbs == rightAbs
}

func ensureSelectedRootLocked() (*os.Root, error) {
	handle, err := openSelectedRootLocked(true)
	if err != nil {
		return nil, err
	}
	previous := rootOverride.anchor
	rootOverride.anchor = handle
	rootOverride.anchorPath = rootOverride.physical
	rootOverride.missing = nil
	_ = previous.Close()
	return handle, nil
}

func EnsureRootDirectory(root string) error {
	rootOverride.Lock()
	if rootOverride.path != "" && filepath.Clean(root) == rootOverride.path {
		_, err := ensureSelectedRootLocked()
		rootOverride.Unlock()
		return err
	}
	rootOverride.Unlock()
	return os.MkdirAll(root, 0700)
}

// OpenSelectedRoot opens the already verified root when path is the explicitly
// selected config directory. The caller owns the returned root handle.
// A non-selected path is left to the caller's existing path handling.
func OpenSelectedRoot(path string) (*os.Root, bool, error) {
	rootOverride.RLock()
	defer rootOverride.RUnlock()
	if rootOverride.path == "" || filepath.Clean(path) != rootOverride.path {
		return nil, false, nil
	}
	root, err := openSelectedRootLocked(false)
	return root, true, err
}

func MarkRoot(root string) error {
	rootOverride.Lock()
	if rootOverride.path != "" && filepath.Clean(root) == rootOverride.path {
		handle, err := ensureSelectedRootLocked()
		if err != nil {
			rootOverride.Unlock()
			return err
		}
		err = markRootHandle(handle)
		rootOverride.Unlock()
		return err
	}
	rootOverride.Unlock()
	if err := os.MkdirAll(root, 0700); err != nil {
		return err
	}
	info, err := os.Lstat(root)
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("managed root is not a real directory: %s", root)
	}
	handle, err := os.OpenRoot(root)
	if err != nil {
		return err
	}
	defer handle.Close()
	return markRootHandle(handle)
}

func markRootHandle(handle *os.Root) error {
	if info, err := handle.Lstat(rootMarker); err == nil {
		if !info.Mode().IsRegular() {
			return fmt.Errorf("managed root marker is not a regular file: %s", rootMarker)
		}
		file, err := handle.Open(rootMarker)
		if err != nil {
			return err
		}
		opened, err := file.Stat()
		if err != nil || !os.SameFile(info, opened) || !opened.Mode().IsRegular() {
			_ = file.Close()
			return fmt.Errorf("managed root marker changed while opening: %v", err)
		}
		data, err := io.ReadAll(file)
		closeErr := file.Close()
		if err != nil {
			return err
		}
		if closeErr != nil {
			return closeErr
		}
		if strings.TrimSpace(string(data)) != "cm" {
			return errors.New("refusing to overwrite invalid managed root marker")
		}
		return nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	file, err := handle.OpenFile(rootMarker, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	if _, err := file.Write([]byte("cm\n")); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		_ = file.Close()
		return err
	}
	return file.Close()
}

func IsManagedRoot(root string) bool {
	rootOverride.RLock()
	if rootOverride.path != "" && filepath.Clean(root) == rootOverride.path {
		handle, err := openSelectedRootLocked(false)
		if err != nil {
			rootOverride.RUnlock()
			return false
		}
		data, err := handle.ReadFile(rootMarker)
		_ = handle.Close()
		rootOverride.RUnlock()
		return err == nil && strings.TrimSpace(string(data)) == "cm"
	}
	rootOverride.RUnlock()
	data, err := os.ReadFile(filepath.Join(root, rootMarker))
	return err == nil && strings.TrimSpace(string(data)) == "cm"
}

func RemoveRootMarker(root string) error {
	rootOverride.RLock()
	if rootOverride.path != "" && filepath.Clean(root) == rootOverride.path {
		handle, err := openSelectedRootLocked(false)
		if errors.Is(err, os.ErrNotExist) {
			rootOverride.RUnlock()
			return nil
		}
		if err != nil {
			rootOverride.RUnlock()
			return err
		}
		err = handle.Remove(rootMarker)
		_ = handle.Close()
		rootOverride.RUnlock()
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	rootOverride.RUnlock()
	err := os.Remove(filepath.Join(root, rootMarker))
	if os.IsNotExist(err) {
		return nil
	}
	return err
}

func StructuredPath(root, name string) string {
	return filepath.Join(root, name+".json")
}

func ExtensionForRoot(root string) string {
	return ".json"
}

func StructuredPathFrom(path, name string) string {
	return filepath.Join(filepath.Dir(path), name+".json")
}
