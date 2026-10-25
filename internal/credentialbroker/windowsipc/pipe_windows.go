//go:build windows

package windowsipc

import (
	"context"
	"errors"
	"io"
	"runtime"

	"golang.org/x/sys/windows"
)

func waitPipe(ctx context.Context, handle windows.Handle) error {
	_, err := overlapped(ctx, handle, func(o *windows.Overlapped, _ *uint32) error { return windows.ConnectNamedPipe(handle, o) })
	if errors.Is(err, windows.ERROR_PIPE_CONNECTED) {
		return nil
	}
	return err
}

type pipeConn struct {
	handle windows.Handle
	ctx    context.Context
}

func (p *pipeConn) Read(b []byte) (int, error) {
	if len(b) == 0 {
		return 0, nil
	}
	n, err := overlapped(p.ctx, p.handle, func(o *windows.Overlapped, done *uint32) error {
		return windows.ReadFile(p.handle, b, done, o)
	})
	runtime.KeepAlive(b)
	if err == nil && n == 0 {
		return 0, io.EOF
	}
	if errors.Is(err, windows.ERROR_BROKEN_PIPE) || errors.Is(err, windows.ERROR_NO_DATA) {
		return int(n), io.EOF
	}
	return int(n), err
}

func (p *pipeConn) Write(b []byte) (int, error) {
	if len(b) == 0 {
		return 0, nil
	}
	n, err := overlapped(p.ctx, p.handle, func(o *windows.Overlapped, done *uint32) error {
		return windows.WriteFile(p.handle, b, done, o)
	})
	runtime.KeepAlive(b)
	return int(n), err
}

func overlapped(ctx context.Context, handle windows.Handle, operation func(*windows.Overlapped, *uint32) error) (uint32, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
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
		return 0, err
	}
	for {
		if ctx.Err() != nil {
			cancelAndDrain(handle, &ov)
			return 0, ctx.Err()
		}
		status, err := windows.WaitForSingleObject(event, 50)
		if err != nil || status != windows.WAIT_OBJECT_0 && status != uint32(windows.WAIT_TIMEOUT) {
			cancelAndDrain(handle, &ov)
			return 0, ErrDenied
		}
		if status == windows.WAIT_OBJECT_0 {
			var result uint32
			err := windows.GetOverlappedResult(handle, &ov, &result, false)
			return result, err
		}
	}
}

func cancelAndDrain(handle windows.Handle, ov *windows.Overlapped) {
	_ = windows.CancelIoEx(handle, ov)
	var discarded uint32
	_ = windows.GetOverlappedResult(handle, ov, &discarded, true)
}
