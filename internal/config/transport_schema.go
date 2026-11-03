package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"go.mewis.me/codemcp/internal/tunnel"
)

const ConfigSchemaVersion = 1

type TransportConfigs struct {
	HTTP       HTTPConfig       `json:"http"`
	Cloudflare CloudflareConfig `json:"cloudflare"`
	OpenAI     tunnel.Config    `json:"openai"`
}

func (cfg Config) MarshalJSON() ([]byte, error) {
	type fields Config
	encoded, err := json.Marshal(fields(cfg))
	if err != nil {
		return nil, err
	}
	var root map[string]json.RawMessage
	if err := json.Unmarshal(encoded, &root); err != nil {
		return nil, err
	}
	delete(root, "http")
	delete(root, "tunnel")
	if raw, ok := root["integrations"]; ok {
		var integrationFields map[string]json.RawMessage
		if err := json.Unmarshal(raw, &integrationFields); err != nil {
			return nil, err
		}
		delete(integrationFields, "cloudflare")
		root["integrations"], err = json.Marshal(integrationFields)
		if err != nil {
			return nil, err
		}
	}
	root["schema_version"] = json.RawMessage("1")
	root["transports"], err = json.Marshal(TransportConfigs{HTTP: cfg.HTTP, Cloudflare: cfg.Integrations.Cloudflare, OpenAI: cfg.Tunnel})
	if err != nil {
		return nil, err
	}
	return json.Marshal(root)
}

func (cfg *Config) UnmarshalJSON(data []byte) error {
	var root map[string]json.RawMessage
	if err := json.Unmarshal(data, &root); err != nil {
		return err
	}
	if root == nil {
		return errors.New("configuration must be an object")
	}
	versionRaw, versioned := root["schema_version"]
	var version int
	if versioned {
		if err := json.Unmarshal(versionRaw, &version); err != nil {
			return fmt.Errorf("schema_version must be an integer: %w", err)
		}
		if version != ConfigSchemaVersion {
			return fmt.Errorf("unsupported config schema_version %d (supported: %d)", version, ConfigSchemaVersion)
		}
	}
	transportsRaw, hasTransports := root["transports"]
	if hasTransports != versioned {
		return errors.New("configuration transports and schema_version must appear together")
	}
	if hasTransports {
		var transportFields map[string]json.RawMessage
		if err := json.Unmarshal(transportsRaw, &transportFields); err != nil || transportFields == nil {
			return errors.New("transports must be an object")
		}
		for key := range transportFields {
			if key != "http" && key != "cloudflare" && key != "openai" {
				return fmt.Errorf("unsupported transport %q", key)
			}
		}
		if rawCloudflare, ok := transportFields["cloudflare"]; ok {
			var cloudflare any
			if err := json.Unmarshal(rawCloudflare, &cloudflare); err != nil {
				return fmt.Errorf("decode transports.cloudflare: %w", err)
			}
			if err := validateCloudflareFields(cloudflare, "transports.cloudflare"); err != nil {
				return err
			}
		}
		for _, key := range []string{"http", "tunnel", "cloudflare", "server", "admin", "auth"} {
			if _, ok := root[key]; ok {
				return fmt.Errorf("configuration contains both canonical transports and legacy %s", key)
			}
		}
		if raw, ok := root["integrations"]; ok {
			var integrations map[string]json.RawMessage
			if err := json.Unmarshal(raw, &integrations); err != nil {
				return fmt.Errorf("decode integrations: %w", err)
			}
			if _, old := integrations["cloudflare"]; old {
				return errors.New("configuration contains both transports.cloudflare and integrations.cloudflare")
			}
		}
	}
	type fields Config
	if err := json.Unmarshal(data, (*fields)(cfg)); err != nil {
		return err
	}
	if hasTransports {
		transports := TransportConfigs{HTTP: cfg.HTTP, Cloudflare: cfg.Integrations.Cloudflare, OpenAI: cfg.Tunnel}
		if err := json.Unmarshal(transportsRaw, &transports); err != nil {
			return fmt.Errorf("decode transports: %w", err)
		}
		cfg.HTTP, cfg.Integrations.Cloudflare, cfg.Tunnel = transports.HTTP, transports.Cloudflare, transports.OpenAI
		return nil
	}
	if raw, ok := root["http"]; ok {
		if err := json.Unmarshal(raw, &cfg.HTTP); err != nil {
			return fmt.Errorf("decode legacy http: %w", err)
		}
	}
	if raw, ok := root["tunnel"]; ok {
		if err := json.Unmarshal(raw, &cfg.Tunnel); err != nil {
			return fmt.Errorf("decode legacy tunnel: %w", err)
		}
	}
	if raw, ok := root["integrations"]; ok {
		var integrations map[string]json.RawMessage
		if err := json.Unmarshal(raw, &integrations); err != nil {
			return err
		}
		if cloudflare, ok := integrations["cloudflare"]; ok {
			if err := json.Unmarshal(cloudflare, &cfg.Integrations.Cloudflare); err != nil {
				return fmt.Errorf("decode legacy integrations.cloudflare: %w", err)
			}
		}
	}
	return nil
}

func legacyTransportSchema(data []byte) (bool, error) {
	var root map[string]json.RawMessage
	if err := json.Unmarshal(data, &root); err != nil {
		return false, err
	}
	if root == nil {
		return false, errors.New("configuration must be an object")
	}
	_, versioned := root["schema_version"]
	_, transports := root["transports"]
	return !versioned && !transports, nil
}

func backupTransportMigration(path string, data []byte) error {
	backup := filepath.Base(path) + ".pre-transports-v1.bak"
	directory, err := os.OpenRoot(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer directory.Close()
	existing, mode, err := readConfigFile(filepath.Join(filepath.Dir(path), backup))
	switch {
	case err == nil:
		if !configFileModeMatchesAtomicWrite(mode) {
			return errors.New("transport migration backup has unsafe permissions; explicit recovery required")
		}
		if !bytes.Equal(existing, data) {
			return errors.New("transport migration backup conflicts with current configuration; explicit recovery required")
		}
		return nil
	case !errors.Is(err, os.ErrNotExist):
		return fmt.Errorf("inspect transport migration backup: %w", err)
	}
	file, err := directory.OpenFile(backup, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if errors.Is(err, os.ErrExist) {
		return errors.New("transport migration backup appeared concurrently; retry after inspection")
	}
	if err != nil {
		return fmt.Errorf("create transport migration backup: %w", err)
	}
	if _, err = file.Write(data); err == nil {
		err = file.Sync()
	}
	err = errors.Join(err, file.Close())
	if err != nil {
		return fmt.Errorf("persist transport migration backup: %w", err)
	}
	return nil
}
