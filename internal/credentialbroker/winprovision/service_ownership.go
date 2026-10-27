package winprovision

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"strings"
)

const serviceOwnershipPrefix = "CodeMCP service ownership: "
const serviceOwnershipVersion = 1

type serviceOwnership struct {
	Version  int      `json:"version"`
	Resource Resource `json:"resource"`
	Token    string   `json:"token"`
}

func knownServiceResource(r Resource) bool {
	if r.Kind != Service {
		return false
	}
	resources, _ := (Proposal{Operation: Install}).resources()
	for _, known := range resources {
		if r == known {
			return true
		}
	}
	return false
}

func validOwnershipToken(token string) bool {
	return len(token) == 64 && strings.Trim(token, "0123456789abcdef") == ""
}

func serviceOwnershipName(r Resource, token string) (string, error) {
	if !knownServiceResource(r) || !validOwnershipToken(token) {
		return "", ErrUnsafe
	}
	body, err := json.Marshal(r)
	if err != nil {
		return "", ErrUnsafe
	}
	sum := sha256.Sum256(body)
	return "owner-" + hex.EncodeToString(sum[:]) + "-" + token + ".json", nil
}

func encodeServiceOwnership(r Resource, token string) ([]byte, error) {
	if _, err := serviceOwnershipName(r, token); err != nil {
		return nil, err
	}
	return json.Marshal(serviceOwnership{Version: serviceOwnershipVersion, Resource: r, Token: token})
}

func decodeServiceOwnership(data []byte, r Resource, token string) error {
	if len(data) == 0 || len(data) > 2048 {
		return ErrUnsafe
	}
	var record serviceOwnership
	if json.Unmarshal(data, &record) != nil || record.Version != serviceOwnershipVersion ||
		record.Resource != r || record.Token != token {
		return ErrUnsafe
	}
	canonical, err := encodeServiceOwnership(r, token)
	if err != nil || !bytes.Equal(canonical, data) {
		return ErrUnsafe
	}
	return nil
}

func readServiceOwnership(r Resource, description string, read func(string) ([]byte, error)) (string, error) {
	token, ok := strings.CutPrefix(description, serviceOwnershipPrefix)
	if !ok || read == nil {
		return "", ErrUnsafe
	}
	name, err := serviceOwnershipName(r, token)
	if err != nil {
		return "", err
	}
	record, err := read(name)
	if err != nil || decodeServiceOwnership(record, r, token) != nil {
		return "", ErrUnsafe
	}
	if _, err := read("retired-" + name); !errors.Is(err, fs.ErrNotExist) {
		return "", ErrUnsafe
	}
	return token, nil
}
