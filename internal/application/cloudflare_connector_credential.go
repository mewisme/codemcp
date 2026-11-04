package application

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"

	cftunnel "go.mewis.me/cf-tunnel"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/secretstore"
)

// SetCloudflareManagedConnectorCredential is the canonical Go mutation owner
// for the connector's own token, distinct from Cloudflare MCP ingress bearer
// credentials. CLI and other approved clients must not write SecretStore
// directly. The released encrypted file store remains active during staging.
func SetCloudflareManagedConnectorCredential(ctx context.Context, root, value string) error {
	if ctx == nil {
		return errors.New("connector credential context is required")
	}
	if _, err := cftunnel.ParseToken(value); err != nil {
		return errors.New("invalid Cloudflare managed connector token format")
	}
	return mutateCloudflareManagedConnectorCredential(ctx, root, secretstore.MutationSet, value)
}

func ClearCloudflareManagedConnectorCredential(ctx context.Context, root string) error {
	return mutateCloudflareManagedConnectorCredential(ctx, root, secretstore.MutationClear, "")
}

func mutateCloudflareManagedConnectorCredential(ctx context.Context, root string, operation secretstore.MutationOperation, value string) error {
	if ctx == nil {
		return errors.New("connector credential context is required")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if strings.TrimSpace(root) == "" {
		return errors.New("connector config root is required")
	}
	return config.WithRootTransaction(root, func() error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := config.ValidateExistingRootState(root); err != nil {
			return err
		}
		cfg, err := config.LoadAt(root)
		if err != nil {
			return err
		}
		if operation == secretstore.MutationClear {
			if name := cfg.Integrations.Cloudflare.Managed.TokenEnv; name != "" &&
				strings.TrimSpace(os.Getenv(name)) != "" {
				return fmt.Errorf("unset Cloudflare managed token import environment variable %s before removal to prevent automatic reimport", name)
			}
		}
		return secretstore.New(root).ApplyMutations([]secretstore.Mutation{{
			Name: config.CloudflareManagedSecretName, Operation: operation, Value: value,
		}})
	})
}

func CloudflareManagedConnectorCredentialConfigured(root string) (bool, error) {
	if strings.TrimSpace(root) == "" {
		return false, errors.New("connector config root is required")
	}
	_, err := secretstore.New(root).Get(config.CloudflareManagedSecretName)
	if errors.Is(err, secretstore.ErrNotFound) {
		return false, nil
	}
	return err == nil, err
}
