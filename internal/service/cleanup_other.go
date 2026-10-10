//go:build !linux

package service

import (
	"context"
	"errors"
)

func cleanupBrokenServiceDefinitions(context.Context, ServiceCleanupOptions) ([]BrokenServiceDefinition, error) {
	return nil, errors.New("managed service definition cleanup currently supports Linux systemd user services only")
}
