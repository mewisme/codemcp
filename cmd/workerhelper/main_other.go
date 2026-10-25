//go:build !linux

package main

import (
	"context"
	"errors"
	"io"
)

func runHelper(context.Context, string, bool) error {
	return errors.New("separately privileged worker helper is not supported on this platform")
}

func diagnoseHelper(ctx context.Context, out io.Writer) error {
	return unsupportedHelperDiagnostic(ctx, out)
}
