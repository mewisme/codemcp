package application

import (
	"errors"
	"fmt"

	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/secretstore"
	tracepkg "go.mewis.me/codemcp/internal/trace"
)

type authSecretSnapshot struct {
	kind   string
	value  string
	exists bool
}

func replaceAuthSecrets(root string, values map[string]string) (func() error, error) {
	order := []string{"mcp", "cloudflare", "admin"}
	snapshots := make([]authSecretSnapshot, 0, len(values))
	for _, kind := range order {
		if _, ok := values[kind]; !ok {
			continue
		}
		value, err := auth.LoadToken(root, kind)
		switch {
		case err == nil:
			snapshots = append(snapshots, authSecretSnapshot{kind: kind, value: value, exists: true})
		case errors.Is(err, secretstore.ErrNotFound):
			snapshots = append(snapshots, authSecretSnapshot{kind: kind})
		default:
			return nil, err
		}
	}
	applied := 0
	for _, snapshot := range snapshots {
		expectedHash := ""
		if snapshot.exists {
			expectedHash = auth.HashToken(snapshot.value)
		}
		if err := auth.MutateToken(root, snapshot.kind, auth.TokenMutation{
			Operation: secretstore.MutationSet, Value: values[snapshot.kind], ExpectedHash: expectedHash,
		}); err != nil {
			var rollbackErr error
			for i := applied - 1; i >= 0; i-- {
				previous := snapshots[i]
				rollbackErr = errors.Join(rollbackErr, rollbackAuthSecretSnapshot(root, previous, values[previous.kind]))
			}
			if rollbackErr != nil {
				return nil, errors.Join(err, rollbackErr, ErrConfigReconciliationRequired)
			}
			return nil, err
		}
		applied++
	}
	return func() error {
		var result error
		for i := len(snapshots) - 1; i >= 0; i-- {
			previous := snapshots[i]
			result = errors.Join(result, rollbackAuthSecretSnapshot(root, previous, values[previous.kind]))
		}
		return result
	}, nil
}

func rollbackAuthSecretSnapshot(root string, previous authSecretSnapshot, currentValue string) error {
	mutation := auth.TokenMutation{Operation: secretstore.MutationClear, ExpectedHash: auth.HashToken(currentValue)}
	if previous.exists {
		mutation.Operation = secretstore.MutationSet
		mutation.Value = previous.value
	}
	return auth.MutateToken(root, previous.kind, mutation)
}

func validateStoredMCPToken(root, expectedHash string) error {
	return validateStoredAuthToken(root, "mcp", expectedHash)
}

func validateStoredAuthToken(root, kind, expectedHash string) error {
	if expectedHash == "" {
		return fmt.Errorf("%s credential hash is not configured; explicit recovery required", kind)
	}
	token, err := auth.LoadToken(root, kind)
	if err != nil && !errors.Is(err, secretstore.ErrNotFound) {
		return err
	}
	if err != nil || !auth.VerifyToken(token, expectedHash) {
		return fmt.Errorf("configured %s credential is missing or inconsistent; explicit recovery required", kind)
	}
	return nil
}

func authSecretPreview(root, kind string, configured bool) (string, error) {
	if !configured {
		return "not configured", nil
	}
	raw, err := auth.LoadToken(root, kind)
	if err == nil {
		return tracepkg.MaskSecret(raw, true), nil
	}
	if errors.Is(err, secretstore.ErrNotFound) {
		return fmt.Sprintf("%s_********legacy", kind), nil
	}
	return "", err
}
