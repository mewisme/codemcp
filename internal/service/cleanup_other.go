//go:build !linux && !darwin && !windows

package service

import (
	"context"
	"errors"
)

func cleanupBrokenServiceDefinitions(context.Context, ServiceCleanupOptions) ([]BrokenServiceDefinition, error) {
	return nil, errors.New("managed service definition cleanup is not supported on this operating system")
}
