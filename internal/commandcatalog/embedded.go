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

const (
	maxEmbeddedCatalogCompressedBytes = 512 << 10
	maxEmbeddedCatalogJSONBytes       = 8 << 20
)

// Embedded returns the verified CLI-owned generated descriptor. It contains
// no runnable code, CLI closures, or runtime configuration values.
func Embedded() (Manifest, error) {
	return decodeEmbedded(embeddedManifest)
}

func decodeEmbedded(data []byte) (Manifest, error) {
	if len(data) > maxEmbeddedCatalogCompressedBytes {
		return Manifest{}, fmt.Errorf("compressed CLI manifest exceeds %d bytes", maxEmbeddedCatalogCompressedBytes)
	}
	reader, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		return Manifest{}, fmt.Errorf("open generated CLI manifest: %w", err)
	}
	raw, readErr := io.ReadAll(io.LimitReader(reader, maxEmbeddedCatalogJSONBytes+1))
	closeErr := reader.Close()
	if readErr != nil {
		return Manifest{}, fmt.Errorf("read generated CLI manifest: %w", readErr)
	}
	if closeErr != nil {
		return Manifest{}, fmt.Errorf("close generated CLI manifest: %w", closeErr)
	}
	if len(raw) > maxEmbeddedCatalogJSONBytes {
		return Manifest{}, fmt.Errorf("decoded CLI manifest exceeds %d bytes", maxEmbeddedCatalogJSONBytes)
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
