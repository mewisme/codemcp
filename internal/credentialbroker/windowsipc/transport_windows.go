//go:build windows

package windowsipc

import (
	"context"
	"errors"
	"maps"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const IOTimeout = 3 * time.Second

type Server struct {
	cfg      Config
	p        principals
	sd       *windows.SECURITY_DESCRIPTOR
	journal  *journal
	handlers map[string]Handler
}

func NewServer(cfg Config, handlers map[string]Handler) (*Server, error) {
	p, err := identities(cfg)
	if err != nil {
		return nil, err
	}
	if err := ensureCurrentSID(p.broker); err != nil {
		return nil, err
	}
	if err := verifyBrokerService(cfg.ServiceName, p.broker, windows.GetCurrentProcessId()); err != nil {
		return nil, err
	}
	if len(handlers) == 0 {
		return nil, ErrDenied
	}
	for operation, handler := range handlers {
		if !validToken(operation, 32) || handler == nil {
			return nil, ErrDenied
		}
	}
	sd, err := makeDescriptor(p, false)
	if err != nil {
		return nil, err
	}
	j, err := newJournal(cfg, p)
	if err != nil {
		return nil, err
	}
	cfg.Key = append([]byte(nil), cfg.Key...)
	return &Server{cfg: cfg, p: p, sd: sd, journal: j, handlers: maps.Clone(handlers)}, nil
}

func (s *Server) Serve(ctx context.Context) error {
	if s == nil || ctx == nil || s.sd == nil || s.journal == nil {
		return ErrDenied
	}
	if err := ensureCurrentSID(s.p.broker); err != nil {
		return err
	}
	if err := verifyBrokerService(s.cfg.ServiceName, s.p.broker, windows.GetCurrentProcessId()); err != nil {
		return err
	}
	path, err := windows.UTF16PtrFromString(s.cfg.PipeName)
	if err != nil {
		return ErrDenied
	}
	attrs := windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), SecurityDescriptor: s.sd}
	for ctx.Err() == nil {
		handle, err := windows.CreateNamedPipe(path,
			windows.PIPE_ACCESS_DUPLEX|windows.FILE_FLAG_OVERLAPPED|windows.FILE_FLAG_FIRST_PIPE_INSTANCE,
			windows.PIPE_TYPE_BYTE|windows.PIPE_READMODE_BYTE|windows.PIPE_WAIT|windows.PIPE_REJECT_REMOTE_CLIENTS,
			1, MaxFrameBytes, MaxFrameBytes, uint32(IOTimeout/time.Millisecond), &attrs)
		if err != nil {
			return ErrDenied
		}
		if sd, err := windows.GetSecurityInfo(handle, windows.SE_KERNEL_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION); err != nil || verifyDescriptor(sd, s.p, false) != nil {
			windows.CloseHandle(handle)
			return ErrDenied
		}
		err = waitPipe(ctx, handle)
		if err == nil {
			s.serveConnection(ctx, handle)
		}
		windows.DisconnectNamedPipe(handle)
		windows.CloseHandle(handle)
		if ctx.Err() != nil {
			return nil
		}
		if err != nil {
			return err
		}
	}
	return nil
}

func (s *Server) serveConnection(ctx context.Context, handle windows.Handle) {
	connCtx, cancel := context.WithTimeout(ctx, IOTimeout)
	defer cancel()
	conn := &pipeConn{handle: handle, ctx: connCtx}
	data, err := readFrame(conn)
	if err != nil {
		return
	}
	if verifyPeerProcess(handle, s.p.controller, false) != nil || verifyClientImpersonation(handle, s.p.controller) != nil {
		return
	}
	req, err := decodeRequest(data)
	if err != nil || verifyRequest(req, s.cfg) != nil {
		return
	}
	if verifyBrokerService(s.cfg.ServiceName, s.p.broker, windows.GetCurrentProcessId()) != nil {
		return
	}
	handler := s.handlers[req.Operation]
	if handler == nil || s.journal.consume(req) != nil || connCtx.Err() != nil {
		return
	}
	if handler(connCtx, req.Scope) != nil || connCtx.Err() != nil {
		return
	}
	receipt, err := newReceipt(req, s.cfg.Key)
	if err != nil {
		return
	}
	_ = writeFrame(conn, receipt)
}

func Call(ctx context.Context, cfg Config, req Request) (Receipt, error) {
	var empty Receipt
	if ctx == nil {
		return empty, ErrDenied
	}
	p, err := identities(cfg)
	if err != nil {
		return empty, err
	}
	if ensureCurrentSID(p.controller) != nil || verifyRequest(req, cfg) != nil {
		return empty, ErrDenied
	}
	ctx, cancel := context.WithTimeout(ctx, IOTimeout)
	defer cancel()
	path, err := windows.UTF16PtrFromString(cfg.PipeName)
	if err != nil {
		return empty, ErrDenied
	}
	var handle windows.Handle
	for {
		if ctx.Err() != nil {
			return empty, ctx.Err()
		}
		handle, err = windows.CreateFile(path, clientRights, 0, nil, windows.OPEN_EXISTING,
			windows.FILE_FLAG_OVERLAPPED|windows.SECURITY_SQOS_PRESENT|windows.SECURITY_IMPERSONATION, 0)
		if err == nil {
			break
		}
		if !errors.Is(err, windows.ERROR_PIPE_BUSY) && !errors.Is(err, windows.ERROR_FILE_NOT_FOUND) {
			return empty, ErrDenied
		}
		select {
		case <-ctx.Done():
			return empty, ctx.Err()
		case <-time.After(25 * time.Millisecond):
		}
	}
	defer windows.CloseHandle(handle)
	sd, err := windows.GetSecurityInfo(handle, windows.SE_KERNEL_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil || verifyDescriptor(sd, p, false) != nil || verifyPeerProcess(handle, p.broker, true) != nil {
		return empty, ErrDenied
	}
	var brokerPID uint32
	if windows.GetNamedPipeServerProcessId(handle, &brokerPID) != nil || verifyBrokerService(cfg.ServiceName, p.broker, brokerPID) != nil {
		return empty, ErrDenied
	}
	conn := &pipeConn{handle: handle, ctx: ctx}
	if writeFrame(conn, req) != nil {
		return empty, ErrDenied
	}
	data, err := readFrame(conn)
	if err != nil {
		return empty, ErrDenied
	}
	if verifyPeerProcess(handle, p.broker, true) != nil || verifyBrokerService(cfg.ServiceName, p.broker, brokerPID) != nil {
		return empty, ErrDenied
	}
	reply, err := decodeReceipt(data)
	if err != nil || VerifyReceipt(reply, req, cfg.Key) != nil {
		return empty, ErrDenied
	}
	return reply, nil
}
