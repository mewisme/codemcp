// Command cataloggen regenerates the read-only public CLI descriptor.
//
// From the repository root:
//
//	go run ./internal/cli/cmd/cataloggen -output internal/commandcatalog/manifest.gen.json.gz
package main

import (
	"compress/gzip"
	"encoding/json"
	"flag"
	"fmt"
	"os"

	"go.mewis.me/codemcp/internal/cli"
	"go.mewis.me/codemcp/internal/cli/catalogsignature"
	"go.mewis.me/codemcp/internal/commandcatalog"
)

func main() {
	output := flag.String("output", "internal/commandcatalog/manifest.gen.json.gz", "destination for generated CLI descriptor gzip JSON")
	flag.Parse()
	if flag.NArg() != 0 {
		fmt.Fprintln(os.Stderr, "cataloggen does not accept positional arguments")
		os.Exit(2)
	}
	manifest, err := cli.ExportCommandCatalog()
	if err != nil {
		fmt.Fprintf(os.Stderr, "export CLI catalog: %v\n", err)
		os.Exit(1)
	}
	signature, err := catalogsignature.Digest("internal/cli")
	if err != nil {
		fmt.Fprintf(os.Stderr, "fingerprint CLI Args source: %v\n", err)
		os.Exit(1)
	}
	manifest.Source.ArgsSourceDigest = signature
	manifest, err = commandcatalog.Seal(manifest.Source, manifest.Commands)
	if err != nil {
		fmt.Fprintf(os.Stderr, "seal CLI source catalog: %v\n", err)
		os.Exit(1)
	}
	data, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		fmt.Fprintf(os.Stderr, "marshal CLI catalog: %v\n", err)
		os.Exit(1)
	}
	data = append(data, '\n')
	file, err := os.Create(*output)
	if err != nil {
		fmt.Fprintf(os.Stderr, "create CLI catalog: %v\n", err)
		os.Exit(1)
	}
	writer := gzip.NewWriter(file) // deterministic gzip: zero timestamp and no host header
	_, writeErr := writer.Write(data)
	closeErr := writer.Close()
	fileErr := file.Close()
	if err := firstError(writeErr, closeErr, fileErr); err != nil {
		fmt.Fprintf(os.Stderr, "write CLI catalog: %v\n", err)
		os.Exit(1)
	}
}

func firstError(errors ...error) error {
	for _, err := range errors {
		if err != nil {
			return err
		}
	}
	return nil
}
