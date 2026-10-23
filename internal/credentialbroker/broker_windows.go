//go:build windows

package credentialbroker

import (
	"context"
	"errors"
	"fmt"
	"io"
	"runtime"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	maxPipeClients   = 16
	maxPipeInstances = maxPipeClients + 1
	pipeClientRights = 0x00120083 // No FILE_CREATE_PIPE_INSTANCE (0x4).
	localPipePrefix  = `\\.\pipe\`
)

var impersonateNamedPipeClient = windows.NewLazySystemDLL("advapi32.dll").NewProc("ImpersonateNamedPipeClient")

type pipeIdentity struct {
	broker     *windows.SID
	controller *windows.SID
}

func validateWindowsConfig(cfg Config, server bool) (pipeIdentity, error) {
	var identity pipeIdentity
	if cfg.BrokerSID == "" || cfg.ControllerSID == "" {
		return identity, ErrIdentity
	}
	broker, err := windows.StringToSid(cfg.BrokerSID)
	if err != nil {
		return identity, fmt.Errorf("%w: invalid broker SID: %v", ErrIdentity, err)
	}
	controller, err := windows.StringToSid(cfg.ControllerSID)
	if err != nil {
		return identity, fmt.Errorf("%w: invalid controller SID: %v", ErrIdentity, err)
	}
	if broker.Equals(controller) {
		return identity, ErrIdentity
	}
	if !strings.HasPrefix(cfg.PipeName, localPipePrefix) {
		return identity, fmt.Errorf("%w: local named pipe path required", ErrProtocol)
	}
	suffix := strings.TrimPrefix(cfg.PipeName, localPipePrefix)
	if len(suffix) == 0 || len(suffix) > 128 {
		return identity, fmt.Errorf("%w: invalid pipe name", ErrProtocol)
	}
	for _, r := range suffix {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' ||
			r >= '0' && r <= '9' || r == '-' || r == '_') {
			return identity, fmt.Errorf("%w: invalid pipe name", ErrProtocol)
		}
	}

	expected := controller
	if server {
		expected = broker
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return identity, fmt.Errorf("%w: current token lookup: %v", ErrIdentity, err)
	}
	if !user.User.Sid.Equals(expected) {
		return identity, ErrIdentity
	}
	return pipeIdentity{broker: broker, controller: controller}, nil
}

func QueryStatus(ctx context.Context, cfg Config) (Status, error) {
	identity, err := validateWindowsConfig(cfg, false)
	if err != nil {
		return Status{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, IOTimeout)
	defer cancel()

	handle, err := openBrokerPipe(ctx, cfg.PipeName)
	if err != nil {
		return Status{}, err
	}
	defer windows.CloseHandle(handle)
	if err := verifyPipeProcess(handle, identity.broker, true); err != nil {
		return Status{}, err
	}

	conn := pipeTransfer{handle: handle, ctx: ctx, deadline: time.Now().Add(IOTimeout)}
	if err := writeFrame(conn, request{Version: ProtocolVersion, Operation: "status"}); err != nil {
		return Status{}, err
	}
	var reply response
	if err := readFrame(conn, &reply); err != nil {
		return Status{}, err
	}
	if err := verifyPipeProcess(handle, identity.broker, true); err != nil {
		return Status{}, err
	}
	if reply.Version != ProtocolVersion || reply.State != StatusNotReady {
		return Status{}, ErrProtocol
	}
	return Status{Version: reply.Version, State: reply.State}, nil
}

func ServeStatus(ctx context.Context, cfg Config) error {
	identity, err := validateWindowsConfig(cfg, true)
	if err != nil {
		return err
	}
	sd, err := brokerPipeSecurityDescriptor(identity)
	if err != nil {
		return err
	}
	attributes := windows.SecurityAttributes{
		Length:             uint32(unsafe.Sizeof(windows.SecurityAttributes{})),
		SecurityDescriptor: sd,
	}
	name, err := windows.UTF16PtrFromString(cfg.PipeName)
	if err != nil {
		return err
	}

	newInstance := func(first bool) (windows.Handle, error) {
		flags := uint32(windows.PIPE_ACCESS_DUPLEX | windows.FILE_FLAG_OVERLAPPED)
		if first {
			flags |= windows.FILE_FLAG_FIRST_PIPE_INSTANCE
		}
		return windows.CreateNamedPipe(
			name, flags,
			windows.PIPE_TYPE_BYTE|windows.PIPE_READMODE_BYTE|windows.PIPE_WAIT|windows.PIPE_REJECT_REMOTE_CLIENTS,
			maxPipeInstances, MaxFrameBytes, MaxFrameBytes, uint32(IOTimeout/time.Millisecond),
			&attributes,
		)
	}

	pending, err := newInstance(true)
	if err != nil {
		return err
	}
	var workers sync.WaitGroup
	defer func() {
		if pending != 0 {
			_ = windows.CloseHandle(pending)
		}
		workers.Wait()
	}()
	slots := make(chan struct{}, maxPipeClients)
	for {
		select {
		case <-ctx.Done():
			return nil
		case slots <- struct{}{}:
		}
		if err := connectBrokerPipe(ctx, pending); err != nil {
			<-slots
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		next, err := newInstance(false)
		if err != nil {
			<-slots
			return err
		}
		connected := pending
		pending = next
		workers.Add(1)
		go func() {
			defer workers.Done()
			defer func() { <-slots }()
			defer windows.CloseHandle(connected)
			defer windows.DisconnectNamedPipe(connected)
			servePipeStatus(ctx, connected, identity.controller)
		}()
	}
}

func brokerPipeSecurityDescriptor(identity pipeIdentity) (*windows.SECURITY_DESCRIPTOR, error) {
	if identity.broker == nil || identity.controller == nil || identity.broker.Equals(identity.controller) {
		return nil, ErrIdentity
	}
	sd, err := windows.SecurityDescriptorFromString(fmt.Sprintf(
		"O:%sD:P(A;;GA;;;%s)(A;;0x%08X;;;%s)",
		identity.broker.String(), identity.broker.String(), pipeClientRights, identity.controller.String(),
	))
	if err != nil {
		return nil, err
	}
	owner, _, err := sd.Owner()
	if err != nil || owner == nil || !owner.Equals(identity.broker) {
		return nil, ErrIdentity
	}
	dacl, _, err := sd.DACL()
	if err != nil || dacl == nil {
		return nil, ErrIdentity
	}
	control, _, err := sd.Control()
	if err != nil || control&windows.SE_DACL_PROTECTED == 0 {
		return nil, ErrIdentity
	}
	return sd, nil
}

func openBrokerPipe(ctx context.Context, name string) (windows.Handle, error) {
	path, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return 0, err
	}
	for {
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		handle, err := windows.CreateFile(
			path, pipeClientRights, 0, nil, windows.OPEN_EXISTING,
			windows.FILE_FLAG_OVERLAPPED|windows.SECURITY_SQOS_PRESENT|windows.SECURITY_IMPERSONATION,
			0,
		)
		if err == nil {
			return handle, nil
		}
		if !errors.Is(err, windows.ERROR_PIPE_BUSY) && !errors.Is(err, windows.ERROR_FILE_NOT_FOUND) {
			return 0, err
		}
		timer := time.NewTimer(25 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return 0, ctx.Err()
		case <-timer.C:
		}
	}
}

func servePipeStatus(ctx context.Context, handle windows.Handle, expected *windows.SID) {
	ctx, cancel := context.WithTimeout(ctx, IOTimeout)
	defer cancel()
	conn := pipeTransfer{handle: handle, ctx: ctx, deadline: time.Now().Add(IOTimeout)}
	var req request
	if err := readFrame(conn, &req); err != nil {
		return
	}
	if err := verifyPipeProcess(handle, expected, false); err != nil {
		return
	}
	if err := verifyImpersonatedPipeClient(handle, expected); err != nil {
		return
	}
	if req.Version != ProtocolVersion || req.Operation != "status" {
		return
	}
	_ = writeFrame(conn, response{Version: ProtocolVersion, State: StatusNotReady})
}

func verifyPipeProcess(handle windows.Handle, expected *windows.SID, serverPeer bool) error {
	if expected == nil {
		return ErrIdentity
	}
	peerID := func() (uint32, error) {
		var pid uint32
		var err error
		if serverPeer {
			err = windows.GetNamedPipeServerProcessId(handle, &pid)
		} else {
			err = windows.GetNamedPipeClientProcessId(handle, &pid)
		}
		return pid, err
	}
	pid, err := peerID()
	if err != nil || pid == 0 {
		return fmt.Errorf("%w: peer process is unavailable: %v", ErrIdentity, err)
	}
	process, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.SYNCHRONIZE, false, pid)
	if err != nil {
		return fmt.Errorf("%w: peer process access denied: %v", ErrIdentity, err)
	}
	defer windows.CloseHandle(process)
	if actual, err := windows.GetProcessId(process); err != nil || actual != pid {
		return ErrIdentity
	}
	var token windows.Token
	if err := windows.OpenProcessToken(process, windows.TOKEN_QUERY, &token); err != nil {
		return fmt.Errorf("%w: peer token inaccessible: %v", ErrIdentity, err)
	}
	defer token.Close()
	user, err := token.GetTokenUser()
	if err != nil || !user.User.Sid.Equals(expected) {
		return ErrIdentity
	}
	var tokenType uint32
	var got uint32
	if err := windows.GetTokenInformation(token, windows.TokenType,
		(*byte)(unsafe.Pointer(&tokenType)), uint32(unsafe.Sizeof(tokenType)), &got); err != nil ||
		got != uint32(unsafe.Sizeof(tokenType)) || tokenType != windows.TokenPrimary {
		return ErrIdentity
	}
	state, err := windows.WaitForSingleObject(process, 0)
	if err != nil || state != uint32(windows.WAIT_TIMEOUT) {
		return ErrIdentity
	}
	again, err := peerID()
	if err != nil || again != pid {
		return ErrIdentity
	}
	return nil
}

func verifyImpersonatedPipeClient(handle windows.Handle, expected *windows.SID) error {
	if expected == nil {
		return ErrIdentity
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	ok, _, err := impersonateNamedPipeClient.Call(uintptr(handle))
	if ok == 0 {
		return fmt.Errorf("%w: client impersonation failed: %v", ErrIdentity, err)
	}
	defer func() {
		// Never return an impersonated runtime thread to Go's scheduler.
		if windows.RevertToSelf() != nil {
			windows.ExitProcess(1)
		}
	}()
	var token windows.Token
	if err := windows.OpenThreadToken(windows.CurrentThread(), windows.TOKEN_QUERY, true, &token); err != nil {
		return fmt.Errorf("%w: client thread token unavailable: %v", ErrIdentity, err)
	}
	defer token.Close()
	var level uint32
	var got uint32
	if err := windows.GetTokenInformation(token, windows.TokenImpersonationLevel,
		(*byte)(unsafe.Pointer(&level)), uint32(unsafe.Sizeof(level)), &got); err != nil ||
		got != uint32(unsafe.Sizeof(level)) || level != windows.SecurityImpersonation {
		return ErrIdentity
	}
	user, err := token.GetTokenUser()
	if err != nil || !user.User.Sid.Equals(expected) {
		return ErrIdentity
	}
	return nil
}

func connectBrokerPipe(ctx context.Context, handle windows.Handle) error {
	_, err := pipeOverlapped(ctx, handle, time.Time{}, func(ov *windows.Overlapped, _ *uint32) error {
		return windows.ConnectNamedPipe(handle, ov)
	})
	if errors.Is(err, windows.ERROR_PIPE_CONNECTED) {
		return nil
	}
	return err
}

type pipeTransfer struct {
	handle   windows.Handle
	ctx      context.Context
	deadline time.Time
}

func (conn pipeTransfer) Read(buffer []byte) (int, error) {
	if len(buffer) == 0 {
		return 0, nil
	}
	n, err := pipeOverlapped(conn.ctx, conn.handle, conn.deadline, func(ov *windows.Overlapped, n *uint32) error {
		return windows.ReadFile(conn.handle, buffer, n, ov)
	})
	runtime.KeepAlive(buffer)
	if err == nil && n == 0 {
		return 0, io.EOF
	}
	if errors.Is(err, windows.ERROR_BROKEN_PIPE) || errors.Is(err, windows.ERROR_NO_DATA) {
		return int(n), io.EOF
	}
	return int(n), err
}

func (conn pipeTransfer) Write(buffer []byte) (int, error) {
	if len(buffer) == 0 {
		return 0, nil
	}
	n, err := pipeOverlapped(conn.ctx, conn.handle, conn.deadline, func(ov *windows.Overlapped, n *uint32) error {
		return windows.WriteFile(conn.handle, buffer, n, ov)
	})
	runtime.KeepAlive(buffer)
	return int(n), err
}

func pipeOverlapped(
	ctx context.Context,
	handle windows.Handle,
	deadline time.Time,
	operation func(*windows.Overlapped, *uint32) error,
) (uint32, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	if !deadline.IsZero() && !time.Now().Before(deadline) {
		return 0, context.DeadlineExceeded
	}
	event, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return 0, err
	}
	defer windows.CloseHandle(event)
	ov := windows.Overlapped{HEvent: event}
	var n uint32
	err = operation(&ov, &n)
	if err == nil || errors.Is(err, windows.ERROR_PIPE_CONNECTED) {
		return n, err
	}
	if !errors.Is(err, windows.ERROR_IO_PENDING) {
		return n, err
	}
	for {
		if err := ctx.Err(); err != nil {
			cancelPipeOperation(handle, &ov)
			return 0, err
		}
		wait := 50 * time.Millisecond
		if !deadline.IsZero() {
			left := time.Until(deadline)
			if left <= 0 {
				cancelPipeOperation(handle, &ov)
				return 0, context.DeadlineExceeded
			}
			if left < wait {
				wait = left
			}
		}
		milliseconds := uint32((wait + time.Millisecond - 1) / time.Millisecond)
		result, err := windows.WaitForSingleObject(event, milliseconds)
		if err != nil {
			cancelPipeOperation(handle, &ov)
			return 0, err
		}
		if result == windows.WAIT_OBJECT_0 {
			var completed uint32
			err := windows.GetOverlappedResult(handle, &ov, &completed, false)
			return completed, err
		}
		if result != uint32(windows.WAIT_TIMEOUT) {
			cancelPipeOperation(handle, &ov)
			return 0, ErrProtocol
		}
	}
}

func cancelPipeOperation(handle windows.Handle, ov *windows.Overlapped) {
	_ = windows.CancelIoEx(handle, ov)
	var discarded uint32
	_ = windows.GetOverlappedResult(handle, ov, &discarded, true)
}

var _ io.Reader = pipeTransfer{}
var _ io.Writer = pipeTransfer{}
