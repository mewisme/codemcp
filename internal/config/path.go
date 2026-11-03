package config

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"go.mewis.me/codemcp/internal/configformat"
)

func RootPath() string { return configformat.RootPath() }

func DefaultPath() string { return filepath.Join(RootPath(), "config.json") }

func Source() (configformat.Source, error) { return SourceAt(RootPath()) }

func SourceAt(root string) (configformat.Source, error) {
	path := filepath.Join(root, "config.json")
	pinned, name, err := openConfigFileRoot(path, false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return configformat.Source{Path: path, Format: configformat.JSON, Ext: ".json", Exists: false}, nil
		}
		return configformat.Source{}, err
	}
	defer pinned.Close()
	info, err := pinned.Lstat(name)
	if err == nil {
		if !info.Mode().IsRegular() {
			return configformat.Source{}, fmt.Errorf("config source must be a regular file: %s", path)
		}
		return configformat.Source{Path: path, Format: configformat.JSON, Ext: ".json", Exists: true}, nil
	}
	if errors.Is(err, os.ErrNotExist) {
		return configformat.Source{Path: path, Format: configformat.JSON, Ext: ".json", Exists: false}, nil
	}
	return configformat.Source{}, err
}

func Path() string { return DefaultPath() }
