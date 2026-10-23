package credentialbroker

import (
	"bytes"
	"encoding/binary"
	"errors"
	"net"
	"testing"
	"time"
)

func TestReadinessProtocolRoundTripAndFrameLimits(t *testing.T) {
	server, client := net.Pipe()
	defer server.Close()
	defer client.Close()
	if err := server.SetDeadline(time.Now().Add(IOTimeout)); err != nil {
		t.Fatal(err)
	}
	if err := client.SetDeadline(time.Now().Add(IOTimeout)); err != nil {
		t.Fatal(err)
	}
	result := make(chan error, 1)
	go func() {
		var got request
		if err := readFrame(server, &got); err != nil {
			result <- err
			return
		}
		if got.Version != ProtocolVersion || got.Operation != "status" {
			result <- ErrProtocol
			return
		}
		result <- writeFrame(server, response{Version: ProtocolVersion, State: StatusNotReady})
	}()
	if err := writeFrame(client, request{Version: ProtocolVersion, Operation: "status"}); err != nil {
		t.Fatal(err)
	}
	var reply response
	if err := readFrame(client, &reply); err != nil {
		t.Fatal(err)
	}
	if err := <-result; err != nil {
		t.Fatal(err)
	}
	if reply.State != StatusNotReady || reply.Version != ProtocolVersion {
		t.Fatalf("unexpected broker readiness reply: %#v", reply)
	}
}

func TestReadinessProtocolRejectsAmbiguousAndUnknownJSON(t *testing.T) {
	for _, tc := range []struct {
		name string
		data string
	}{
		{"duplicate-version", `{"version":1,"version":2,"operation":"status"}`},
		{"duplicate-operation", `{"version":1,"operation":"status","operation":"grant"}`},
		{"case-alias", `{"version":1,"Version":2,"operation":"status"}`},
		{"wrong-case", `{"VERSION":1,"operation":"status"}`},
		{"missing-field", `{"version":1}`},
		{"null-field", `{"version":1,"operation":null}`},
		{"unknown-field", `{"version":1,"operation":"status","credential":"secret"}`},
		{"array", `[{"version":1,"operation":"status"}]`},
		{"trailing-object", `{"version":1,"operation":"status"}{}`},
		{"invalid-field-type", `{"version":"1","operation":"status"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var frame bytes.Buffer
			var length [4]byte
			binary.BigEndian.PutUint32(length[:], uint32(len(tc.data)))
			_, _ = frame.Write(length[:])
			_, _ = frame.WriteString(tc.data)
			var dst request
			if err := readFrame(&frame, &dst); !errors.Is(err, ErrProtocol) {
				t.Fatalf("ambiguous or invalid broker frame was accepted: %v", err)
			}
		})
	}
}

func TestReadinessResponseRequiresExactFields(t *testing.T) {
	for _, data := range []string{
		`{"version":1,"State":"READY"}`,
		`{"version":1,"state":"NOT_READY","State":"READY"}`,
		`{"version":1}`,
		`{"version":1,"state":"NOT_READY","token":"invalid"}`,
	} {
		var frame bytes.Buffer
		var header [4]byte
		binary.BigEndian.PutUint32(header[:], uint32(len(data)))
		_, _ = frame.Write(header[:])
		_, _ = frame.WriteString(data)
		var reply response
		if err := readFrame(&frame, &reply); !errors.Is(err, ErrProtocol) {
			t.Fatalf("malformed broker response accepted: %q (%v)", data, err)
		}
	}
}

func TestReadinessProtocolRejectsOversizedFrameWithoutAllocatingPayload(t *testing.T) {
	server, client := net.Pipe()
	defer server.Close()
	defer client.Close()
	var header [4]byte
	binary.BigEndian.PutUint32(header[:], MaxFrameBytes+1)
	go func() { _, _ = client.Write(header[:]) }()
	var request request
	if err := readFrame(server, &request); !errors.Is(err, ErrProtocol) {
		t.Fatalf("oversized broker request was accepted: %v", err)
	}
}
