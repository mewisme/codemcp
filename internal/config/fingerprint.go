package config

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
)

func RuntimeFingerprint(cfg Config) (string, error) {
	credentialDigest := func(value string) string {
		value = strings.TrimSpace(value)
		if value == "" {
			return ""
		}
		sum := sha256.Sum256([]byte(value))
		return hex.EncodeToString(sum[:])
	}
	safe := cfg
	safe.HTTP.MCP.Auth.TokenHash = credentialDigest(cfg.HTTP.MCP.Auth.TokenHash)
	safe.Tunnel.APIKey = credentialDigest(cfg.Tunnel.APIKey)
	safe.Tunnel.Admin.Key = credentialDigest(cfg.Tunnel.Admin.Key)
	data, err := json.Marshal(safe)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:]), nil
}
