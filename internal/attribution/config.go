package attribution

import (
	"os"
	"path/filepath"

	"go.mewis.me/codemcp/internal/configformat"
)

type Config struct {
	Commit      bool `json:"commit"`
	PullRequest bool `json:"pull_request"`
}

func DefaultConfig() Config {
	return Config{Commit: true, PullRequest: true}
}

func LoadConfig() (Config, error) {
	cfg := DefaultConfig()
	data, err := os.ReadFile(filepath.Join(configformat.RootPath(), "config.json"))
	if os.IsNotExist(err) {
		return cfg, nil
	}
	if err != nil {
		return Config{}, err
	}

	var root struct {
		Attribution *struct {
			Commit      *bool `json:"commit"`
			PullRequest *bool `json:"pull_request"`
		} `json:"attribution"`
	}
	if err := configformat.Unmarshal(configformat.JSON, data, &root); err != nil {
		return Config{}, err
	}
	if root.Attribution == nil {
		return cfg, nil
	}
	if root.Attribution.Commit != nil {
		cfg.Commit = *root.Attribution.Commit
	}
	if root.Attribution.PullRequest != nil {
		cfg.PullRequest = *root.Attribution.PullRequest
	}
	return cfg, nil
}
