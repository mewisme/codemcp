package desktoptransport

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

type clientConformanceFixture struct {
	Version int `json:"version"`
	Frames  []struct {
		Name string          `json:"name"`
		Wire json.RawMessage `json:"wire"`
	} `json:"frames"`
}

func TestDesktopClientConformanceFixtureMatchesGoWireContract(t *testing.T) {
	t.Parallel()

	path := filepath.Join("testdata", "client-conformance-v1.json")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}

	var fixture clientConformanceFixture
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	if fixture.Version != DiscoveryVersion {
		t.Fatalf("fixture version=%d want=%d", fixture.Version, DiscoveryVersion)
	}
	if len(fixture.Frames) == 0 {
		t.Fatal("client conformance fixture has no frames")
	}

	for _, test := range fixture.Frames {
		test := test
		t.Run(test.Name, func(t *testing.T) {
			t.Parallel()

			var expected wireFrame
			if err := json.Unmarshal(test.Wire, &expected); err != nil {
				t.Fatalf("decode fixture wire frame: %v", err)
			}

			var encoded bytes.Buffer
			if err := writeWireFrame(&encoded, expected); err != nil {
				t.Fatalf("write fixture wire frame: %v", err)
			}
			if encoded.Len() < 4 {
				t.Fatalf("encoded frame length=%d", encoded.Len())
			}
			payloadBytes := int(binary.BigEndian.Uint32(encoded.Bytes()[:4]))
			if payloadBytes != encoded.Len()-4 {
				t.Fatalf("length prefix=%d payload=%d", payloadBytes, encoded.Len()-4)
			}

			actual, err := readWireFrame(bytes.NewReader(encoded.Bytes()))
			if err != nil {
				t.Fatalf("read fixture wire frame: %v", err)
			}
			if actual.Auth != expected.Auth {
				t.Fatalf("auth changed during round trip")
			}

			actualEnvelope, err := json.Marshal(actual.Envelope)
			if err != nil {
				t.Fatal(err)
			}
			expectedEnvelope, err := json.Marshal(expected.Envelope)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(actualEnvelope, expectedEnvelope) {
				t.Fatalf("envelope round trip mismatch\nactual:   %s\nexpected: %s", actualEnvelope, expectedEnvelope)
			}
		})
	}
}
