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
	path string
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
		rootOverride.path = ""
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
	rootOverride.Lock()
	rootOverride.path = clean
	rootOverride.Unlock()
	return nil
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

func MarkRoot(root string) error {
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
	if info, err := handle.Lstat(rootMarker); err == nil {
		if !info.Mode().IsRegular() {
			return fmt.Errorf("managed root marker is not a regular file: %s", rootMarker)
		}
		file, err := handle.Open(rootMarker)
		if err != nil {
			return err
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
	data, err := os.ReadFile(filepath.Join(root, rootMarker))
	return err == nil && strings.TrimSpace(string(data)) == "cm"
}

func RemoveRootMarker(root string) error {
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
