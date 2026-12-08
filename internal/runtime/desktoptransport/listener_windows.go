//go:build windows

package desktoptransport

import (
	"context"
	"errors"
	"io"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"

	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

type namedPipeListener struct {
	name     string
	sa       windows.SecurityAttributes
	mu       sync.Mutex
	pending  windows.Handle
	closed   bool
	endpoint Endpoint
	// connecting is the handle Accept is blocked on; connectDone closes when it returns.
	connecting  windows.Handle
	connectDone chan struct{}
}

func listenNative(_ string, binding desktopprotocol.RuntimeBinding) (transportListener, error) {
	name := `\\.\pipe\codemcp-desktop-` + strings.TrimPrefix(string(binding.TargetID), "target_")
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return nil, err
	}
	sd, err := windows.SecurityDescriptorFromString("D:P(A;;GA;;;" + user.User.Sid.String() + ")")
	if err != nil {
		return nil, err
	}
	listener := &namedPipeListener{
		name: name,
		sa: windows.SecurityAttributes{
			Length:             uint32(unsafe.Sizeof(windows.SecurityAttributes{})),
			SecurityDescriptor: sd,
		},
		endpoint: Endpoint{
			Kind:     EndpointNamedPipe,
			Address:  name,
			Ready:    true,
			Channels: []desktopprotocol.ChannelRole{desktopprotocol.ChannelControl, desktopprotocol.ChannelStream},
		},
	}
	first, err := listener.newInstance(true)
	if err != nil {
		return nil, err
	}
	listener.pending = first
	return listener, nil
}

func (listener *namedPipeListener) newInstance(first bool) (windows.Handle, error) {
	name, err := windows.UTF16PtrFromString(listener.name)
	if err != nil {
		return 0, err
	}
	flags := uint32(windows.PIPE_ACCESS_DUPLEX)
	if first {
		flags |= windows.FILE_FLAG_FIRST_PIPE_INSTANCE
	}
	return windows.CreateNamedPipe(
		name,
		flags,
		windows.PIPE_TYPE_BYTE|windows.PIPE_READMODE_BYTE|windows.PIPE_WAIT,
		windows.PIPE_UNLIMITED_INSTANCES,
		maxTransportFrameBytes,
		maxTransportFrameBytes,
		0,
		&listener.sa,
	)
}

func (listener *namedPipeListener) Accept() (io.ReadWriteCloser, error) {
	var err error
	listener.mu.Lock()
	if listener.closed {
		listener.mu.Unlock()
		return nil, netErrClosed()
	}
	handle := listener.pending
	listener.pending = 0
	if handle == 0 {
		handle, err = listener.newInstance(false)
		if err != nil {
			listener.mu.Unlock()
			return nil, err
		}
	}
	listener.pending = handle
	done := make(chan struct{})
	listener.connecting, listener.connectDone = handle, done
	listener.mu.Unlock()

	err = windows.ConnectNamedPipe(handle, nil)
	if errors.Is(err, windows.ERROR_PIPE_CONNECTED) {
		err = nil
	}

	listener.mu.Lock()
	if listener.pending == handle {
		listener.pending = 0
	}
	listener.connecting = 0
	closed := listener.closed
	listener.mu.Unlock()
	close(done)
	if err != nil || closed {
		_ = windows.CloseHandle(handle)
		if closed {
			return nil, netErrClosed()
		}
		return nil, err
	}
	return &namedPipeConn{handle: handle}, nil
}

func (listener *namedPipeListener) Close() error {
	listener.mu.Lock()
	if listener.closed {
		listener.mu.Unlock()
		return nil
	}
	listener.closed = true
	pending := listener.pending
	listener.pending = 0
	connecting, done := listener.connecting, listener.connectDone
	listener.mu.Unlock()
	if pending == 0 {
		return nil
	}
	if connecting != pending {
		return windows.CloseHandle(pending)
	}
	// Accept is blocked in ConnectNamedPipe on this handle and closes it when it
	// returns. Cancellation issued before the call starts is lost, so repeat it.
	timeout := time.After(2 * time.Second)
	for {
		_ = windows.CancelIoEx(pending, nil)
		select {
		case <-done:
			return nil
		case <-timeout:
			return errors.New("desktop transport listener accept did not stop")
		case <-time.After(10 * time.Millisecond):
		}
	}
}

func (listener *namedPipeListener) Endpoint() Endpoint { return listener.endpoint }

type namedPipeConn struct {
	mu     sync.Mutex
	handle windows.Handle
	closed bool
}

func (conn *namedPipeConn) Read(buffer []byte) (int, error) {
	conn.mu.Lock()
	handle := conn.handle
	closed := conn.closed
	conn.mu.Unlock()
	if closed {
		return 0, io.EOF
	}
	var read uint32
	err := windows.ReadFile(handle, buffer, &read, nil)
	if errors.Is(err, windows.ERROR_BROKEN_PIPE) || errors.Is(err, windows.ERROR_NO_DATA) {
		return int(read), io.EOF
	}
	return int(read), err
}

func (conn *namedPipeConn) Write(buffer []byte) (int, error) {
	conn.mu.Lock()
	handle := conn.handle
	closed := conn.closed
	conn.mu.Unlock()
	if closed {
		return 0, io.ErrClosedPipe
	}
	var written uint32
	err := windows.WriteFile(handle, buffer, &written, nil)
	return int(written), err
}

func (conn *namedPipeConn) Close() error {
	conn.mu.Lock()
	if conn.closed {
		conn.mu.Unlock()
		return nil
	}
	conn.closed = true
	handle := conn.handle
	conn.handle = 0
	conn.mu.Unlock()
	// Handles are synchronous: CloseHandle would block behind a Read blocked in
	// another goroutine, so cancel its I/O first.
	_ = windows.CancelIoEx(handle, nil)
	_ = windows.DisconnectNamedPipe(handle)
	return windows.CloseHandle(handle)
}

func dialNamedPipe(ctx context.Context, name string) (io.ReadWriteCloser, error) {
	namePtr, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return nil, err
	}
	for {
		handle, err := windows.CreateFile(
			namePtr,
			windows.GENERIC_READ|windows.GENERIC_WRITE,
			0,
			nil,
			windows.OPEN_EXISTING,
			0,
			0,
		)
		if err == nil {
			return &namedPipeConn{handle: handle}, nil
		}
		if !errors.Is(err, windows.ERROR_PIPE_BUSY) {
			return nil, err
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(50 * time.Millisecond):
		}
	}
}

func wslLoopbackSupported() bool { return false }

type closedTransportError struct{}

func (closedTransportError) Error() string   { return "desktop transport listener is closed" }
func (closedTransportError) Timeout() bool   { return false }
func (closedTransportError) Temporary() bool { return false }

func netErrClosed() error { return closedTransportError{} }
