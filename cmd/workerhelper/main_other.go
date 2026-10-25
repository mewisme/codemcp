//go:build !linux

package main

import (
	"context"
	"errors"
)

func runHelper(context.Context, string, bool) error {
	return errors.New("separately privileged worker helper is not supported on this platform")
}
