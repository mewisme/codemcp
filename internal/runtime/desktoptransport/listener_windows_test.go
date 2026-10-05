//go:build windows

package desktoptransport

import (
	"context"
	"io"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

func TestWindowsNamedPipeTransportAcceptsIndependentConnections(t *testing.T) {
	binding := desktopprotocol.RuntimeBinding{
		Version:   desktopprotocol.Version,
		RuntimeID: desktopprotocol.RuntimeID("inst_0123456789abcdef0123456789abcdef"),
		RunID:     desktopprotocol.RunID("run_0123456789abcdef"),
		TargetID:  desktopprotocol.TargetID("target_0123456789abcdef"),
	}
	listener, err := listenNative("", binding)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	endpoint := listener.Endpoint()
	if endpoint.Kind != EndpointNamedPipe || !strings.HasPrefix(strings.ToLower(endpoint.Address), `\\.\pipe\codemcp-desktop-`) {
		t.Fatalf("named pipe endpoint=%#v", endpoint)
	}
	if err := endpoint.Validate(); err != nil {
		t.Fatal(err)
	}

	accepted := make(chan io.ReadWriteCloser, 2)
	errs := make(chan error, 1)
	go func() {
		for range 2 {
			conn, err := listener.Accept()
			if err != nil {
				errs <- err
				return
			}
			accepted <- conn
		}
	}()
	for range 2 {
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		conn, err := DialEndpoint(ctx, endpoint)
		cancel()
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		select {
		case acceptedConn := <-accepted:
			defer acceptedConn.Close()
		case err := <-errs:
			t.Fatal(err)
		case <-time.After(time.Second):
			t.Fatal("named pipe listener did not accept connection")
		}
	}
}
