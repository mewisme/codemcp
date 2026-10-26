package auth

import (
	"errors"
	"fmt"
	"strings"

	"go.mewis.me/codemcp/internal/secretstore"
)

var (
	MCPTokenSecretName        = secretstore.AccountName(secretstore.DomainAuth, "mcp-token")
	CloudflareTokenSecretName = secretstore.AccountName(secretstore.DomainAuth, "cloudflare-mcp-token")
	AdminTokenSecretName      = secretstore.AccountName(secretstore.DomainAuth, "admin-token")
	ErrStaleTokenMutation     = errors.New("authentication token changed since it was read")
)

type TokenMutation struct {
	Operation    secretstore.MutationOperation
	Value        string
	ExpectedHash string
}

func SecretEntries() []string {
	return []string{MCPTokenSecretName, CloudflareTokenSecretName}
}

func LoadToken(root, kind string) (string, error) {
	name, err := tokenSecretName(kind)
	if err != nil {
		return "", err
	}
	return secretstore.New(root).Get(name)
}

func StoreToken(root, kind, token string) error {
	name, err := tokenSecretName(kind)
	if err != nil {
		return err
	}
	token = strings.TrimSpace(token)
	if token == "" {
		return errors.New("authentication token cannot be blank; use an explicit clear mutation")
	}
	return secretstore.New(root).Put(name, token)
}

func MutateToken(root, kind string, mutation TokenMutation) error {
	name, err := tokenSecretName(kind)
	if err != nil {
		return err
	}
	store := secretstore.New(root)
	current, err := store.Get(name)
	if err != nil && !errors.Is(err, secretstore.ErrNotFound) {
		return err
	}
	if mutation.ExpectedHash != "" {
		if err != nil || !VerifyToken(current, mutation.ExpectedHash) {
			return ErrStaleTokenMutation
		}
	} else if err == nil && mutation.Operation != secretstore.MutationKeep {
		return ErrStaleTokenMutation
	}
	return store.ApplyMutations([]secretstore.Mutation{{Name: name, Operation: mutation.Operation, Value: mutation.Value}})
}

func TokenConfigured(root, kind string) (bool, error) {
	_, err := LoadToken(root, kind)
	if errors.Is(err, secretstore.ErrNotFound) {
		return false, nil
	}
	return err == nil, err
}

func tokenSecretName(kind string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "mcp":
		return MCPTokenSecretName, nil
	case "cloudflare":
		return CloudflareTokenSecretName, nil
	default:
		return "", fmt.Errorf("unsupported auth kind: %s", kind)
	}
}
