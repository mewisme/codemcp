//go:build windows

package windowsipc

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestWindowsPipeAcceptsIndependentConcurrentClients(t *testing.T) {
	var entropy [12]byte
	if _, err := rand.Read(entropy[:]); err != nil {
		t.Fatal(err)
	}
	name, err := windows.UTF16PtrFromString(`\\.\pipe\codemcp-isolated-` + hex.EncodeToString(entropy[:]))
	if err != nil {
		t.Fatal(err)
	}
	var servers []windows.Handle
	defer func() {
		for _, h := range servers {
			windows.CloseHandle(h)
		}
	}()
	for i := 0; i < maxPipeInstances; i++ {
		access := uint32(windows.PIPE_ACCESS_DUPLEX | windows.FILE_FLAG_OVERLAPPED)
		if i == 0 {
			access |= windows.FILE_FLAG_FIRST_PIPE_INSTANCE
		}
		h, err := windows.CreateNamedPipe(name, access, windows.PIPE_TYPE_BYTE|windows.PIPE_READMODE_BYTE|windows.PIPE_REJECT_REMOTE_CLIENTS,
			uint32(maxPipeInstances), 4096, 4096, uint32(IOTimeout/time.Millisecond), nil)
		if err != nil {
			t.Fatalf("cannot allocate independent instance %d: %v", i, err)
		}
		servers = append(servers, h)
	}
	ctx, cancel := context.WithTimeout(context.Background(), IOTimeout)
	defer cancel()
	results := make(chan error, maxPipeInstances)
	for _, handle := range servers {
		go func(h windows.Handle) { results <- waitPipe(ctx, h) }(handle)
	}
	var clients []windows.Handle
	defer func() {
		for _, h := range clients {
			windows.CloseHandle(h)
		}
	}()
	for i := 0; i < maxPipeInstances; i++ {
		h, err := windows.CreateFile(name, windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING,
			windows.FILE_FLAG_OVERLAPPED|windows.SECURITY_SQOS_PRESENT|windows.SECURITY_IMPERSONATION, 0)
		if err != nil {
			t.Fatalf("client %d was blocked by another client's connection: %v", i, err)
		}
		clients = append(clients, h)
	}
	for i := 0; i < maxPipeInstances; i++ {
		if err := <-results; err != nil {
			t.Fatalf("client connection %d failed: %v", i, err)
		}
	}
	wrong, err := windows.StringToSid("S-1-5-19")
	if err != nil {
		t.Fatal(err)
	}
	current, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	if wrong.Equals(current.User.Sid) {
		wrong, _ = windows.StringToSid("S-1-5-20")
	}
	if !errors.Is(verifyPeerProcess(servers[0], wrong, false), ErrDenied) ||
		!errors.Is(verifyPeerProcess(clients[0], wrong, true), ErrDenied) {
		t.Fatal("named-pipe kernel PID/token checks accepted a substituted peer SID")
	}
}

func TestWindowsPipePendingConnectCancelsAndDrains(t *testing.T) {
	var entropy [12]byte
	if _, err := rand.Read(entropy[:]); err != nil {
		t.Fatal(err)
	}
	name, err := windows.UTF16PtrFromString(`\\.\pipe\codemcp-isolated-cancel-` + hex.EncodeToString(entropy[:]))
	if err != nil {
		t.Fatal(err)
	}
	handle, err := windows.CreateNamedPipe(name, windows.PIPE_ACCESS_DUPLEX|windows.FILE_FLAG_OVERLAPPED|windows.FILE_FLAG_FIRST_PIPE_INSTANCE,
		windows.PIPE_TYPE_BYTE|windows.PIPE_READMODE_BYTE|windows.PIPE_REJECT_REMOTE_CLIENTS, 1, 4096, 4096, uint32(IOTimeout/time.Millisecond), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(handle)
	ctx, cancel := context.WithCancel(context.Background())
	result := make(chan error, 1)
	go func() { result <- waitPipe(ctx, handle) }()
	time.Sleep(30 * time.Millisecond)
	cancel()
	select {
	case err := <-result:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("pending connection did not honor cancellation: %v", err)
		}
	case <-time.After(IOTimeout):
		t.Fatal("pending connection did not drain after cancellation")
	}
}
