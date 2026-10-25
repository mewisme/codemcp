//go:build !linux

package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"runtime"
)

func unsupportedHelperDiagnostic(ctx context.Context, out io.Writer) error {
	if ctx == nil || out == nil {
		return errors.New("invalid helper diagnostics request")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return json.NewEncoder(out).Encode(map[string]any{
		"platform": runtime.GOOS, "native_worker_ready": false,
		"helper_installed": false, "reason": "privileged_worker_helper_unimplemented_for_platform",
	})
}
