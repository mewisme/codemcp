// cm-verify is a standalone, statically compiled release-signature verifier.
// The bootstrap installers authenticate its binary against an independently
// pinned SHA-256 digest *before* running it. It does not execute CodeMCP.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"strings"
	"time"

	"go.mewis.me/codemcp/internal/update"
)

func run(args []string) error {
	flags := flag.NewFlagSet("cm-verify", flag.ContinueOnError)
	flags.SetOutput(os.Stderr)
	version := flags.String("version", "", "release tag to verify")
	checksums := flags.String("checksums", "", "path to downloaded checksum manifest")
	bundle := flags.String("bundle", "", "path to downloaded Sigstore bundle")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected positional arguments")
	}
	if strings.TrimSpace(*version) == "" || strings.TrimSpace(*checksums) == "" || strings.TrimSpace(*bundle) == "" {
		return errors.New("--version, --checksums, and --bundle are required")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	if err := update.VerifyChecksumSignature(ctx, *checksums, *bundle, *version); err != nil {
		return fmt.Errorf("release manifest signature is not trusted: %w", err)
	}
	fmt.Fprintln(os.Stdout, "CodeMCP release manifest Sigstore signature verified")
	return nil
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "cm-verify:", err)
		os.Exit(1)
	}
}
