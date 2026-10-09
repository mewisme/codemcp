package commandcatalog

import (
	"bytes"
	"compress/gzip"
	_ "embed"
	"encoding/json"
	"fmt"
	"io"
)

//go:embed manifest.gen.json.gz
var embeddedManifest []byte

// Embedded returns the verified CLI-owned generated descriptor. It contains
// no runnable code, CLI closures, or runtime configuration values.
func Embedded() (Manifest, error) {
	reader, err := gzip.NewReader(bytes.NewReader(embeddedManifest))
	if err != nil {
		return Manifest{}, fmt.Errorf("open generated CLI manifest: %w", err)
	}
	raw, readErr := io.ReadAll(reader)
	closeErr := reader.Close()
	if readErr != nil {
		return Manifest{}, fmt.Errorf("read generated CLI manifest: %w", readErr)
	}
	if closeErr != nil {
		return Manifest{}, fmt.Errorf("close generated CLI manifest: %w", closeErr)
	}
	var snapshot Manifest
	if err := json.Unmarshal(raw, &snapshot); err != nil {
		return Manifest{}, fmt.Errorf("decode generated CLI manifest: %w", err)
	}
	if err := Verify(snapshot); err != nil {
		return Manifest{}, fmt.Errorf("verify generated CLI manifest: %w", err)
	}
	return snapshot, nil
}
