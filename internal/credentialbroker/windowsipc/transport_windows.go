//go:build windows

package windowsipc

import (
	"bytes"
	"context"
	"errors"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const IOTimeout = 3 * time.Second
const maxPipeInstances = 8

type Server struct {
	cfg           Config
	p             principals
	sd            *windows.SECURITY_DESCRIPTOR
	journal       *journal
	workerHandler WorkerOperationHandler
}

func NewWorkerServer(cfg Config, handler WorkerOperationHandler) (*Server, error) {
	if handler == nil || len(cfg.WorkerGrantKey) != 32 || len(cfg.Key) != 32 ||
		bytes.Equal(cfg.WorkerGrantKey, cfg.Key) {
		return nil, ErrDenied
	}
	server, err := NewServer(cfg)
	if err != nil {
		return nil, err
	}
	server.cfg.WorkerGrantKey = append([]byte(nil), cfg.WorkerGrantKey...)
	server.workerHandler = handler
	return server, nil
}

func NewServer(cfg Config) (*Server, error) {
	p, err := identities(cfg)
	if err != nil {
		return nil, err
	}
	if err := ensureCurrentSID(p.broker); err != nil {
		return nil, err
	}
	if err := verifyBrokerService(cfg.ServiceName, p.broker, windows.GetCurrentProcessId(), cfg.BrokerImageSHA256); err != nil {
		return nil, err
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
	cfg.WorkerGrantKey = nil
	return &Server{cfg: cfg, p: p, sd: sd, journal: j}, nil
}

func (s *Server) Serve(ctx context.Context) error {
	if s == nil || ctx == nil || s.sd == nil || s.journal == nil {
		return ErrDenied
	}
	defer clear(s.cfg.Key)
	defer clear(s.cfg.WorkerGrantKey)
	if err := ensureCurrentSID(s.p.broker); err != nil {
		return err
	}
	if err := verifyBrokerService(s.cfg.ServiceName, s.p.broker, windows.GetCurrentProcessId(), s.cfg.BrokerImageSHA256); err != nil {
		return err
	}
	path, err := windows.UTF16PtrFromString(s.cfg.PipeName)
	if err != nil {
		return ErrDenied
	}
	attrs := windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), SecurityDescriptor: s.sd}
	var handles []windows.Handle
	defer func() {
		for _, handle := range handles {
			windows.CloseHandle(handle)
		}
	}()
	for i := 0; i < maxPipeInstances; i++ {
		access := uint32(windows.PIPE_ACCESS_DUPLEX | windows.FILE_FLAG_OVERLAPPED)
		if i == 0 {
			access |= windows.FILE_FLAG_FIRST_PIPE_INSTANCE
		}
		handle, err := windows.CreateNamedPipe(path, access,
			windows.PIPE_TYPE_BYTE|windows.PIPE_READMODE_BYTE|windows.PIPE_WAIT|windows.PIPE_REJECT_REMOTE_CLIENTS,
			uint32(maxPipeInstances), MaxFrameBytes, MaxFrameBytes, uint32(IOTimeout/time.Millisecond), &attrs)
		if err != nil {
			return ErrDenied
		}
		handles = append(handles, handle)
		if sd, err := windows.GetSecurityInfo(handle, windows.SE_KERNEL_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION); err != nil || verifyDescriptor(sd, s.p, false) != nil {
			return ErrDenied
		}
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	var group sync.WaitGroup
	errors := make(chan error, len(handles))
	for _, handle := range handles {
		group.Add(1)
		go func(handle windows.Handle) {
			defer group.Done()
			for ctx.Err() == nil {
				err := waitPipe(ctx, handle)
				if err == nil {
					s.serveConnection(ctx, handle)
				}
				_ = windows.DisconnectNamedPipe(handle)
				if ctx.Err() != nil {
					return
				}
				if err != nil {
					errors <- ErrDenied
					cancel()
					return
				}
			}
		}(handle)
	}
	group.Wait()
	select {
	case err := <-errors:
		return err
	default:
		return nil
	}
}

func (s *Server) serveConnection(ctx context.Context, handle windows.Handle) {
	connCtx, cancel := context.WithTimeout(ctx, IOTimeout)
	defer cancel()
	conn := &pipeConn{handle: handle, ctx: connCtx}
	data, err := readFrameLimit(conn, MaxWorkerFrameBytes)
	if err != nil {
		return
	}
	if verifyPeerProcess(handle, s.p.controller, false) != nil || verifyClientImpersonation(handle, s.p.controller) != nil {
		return
	}
	if verifyBrokerService(s.cfg.ServiceName, s.p.broker, windows.GetCurrentProcessId(), s.cfg.BrokerImageSHA256) != nil {
		return
	}
	if req, err := decodeRequest(data); err == nil {
		if verifyRequest(req, s.cfg) != nil || s.journal.consume(req) != nil || connCtx.Err() != nil {
			return
		}
		receipt, err := newReceipt(req, s.cfg.Key)
		if err == nil {
			_ = writeFrame(conn, receipt)
		}
		return
	}
	workerReq, err := decodeWorkerRequest(data)
	if err != nil {
		return
	}
	receipt, err := executeWorkerOperation(connCtx, s.cfg, workerReq, time.Now(), s.journal.consume, s.workerHandler)
	if err == nil {
		_ = writeFrame(conn, receipt)
	}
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
	if windows.GetNamedPipeServerProcessId(handle, &brokerPID) != nil || verifyBrokerService(cfg.ServiceName, p.broker, brokerPID, cfg.BrokerImageSHA256) != nil {
		return empty, ErrDenied
	}
	conn := &pipeConn{handle: handle, ctx: ctx}
	if writeFrame(conn, req) != nil {
		if ctx.Err() != nil {
			return empty, ctx.Err()
		}
		return empty, ErrDenied
	}
	data, err := readFrame(conn)
	if err != nil {
		if ctx.Err() != nil {
			return empty, ctx.Err()
		}
		return empty, ErrDenied
	}
	if verifyPeerProcess(handle, p.broker, true) != nil || verifyBrokerService(cfg.ServiceName, p.broker, brokerPID, cfg.BrokerImageSHA256) != nil {
		return empty, ErrDenied
	}
	reply, err := decodeReceipt(data)
	if err != nil || VerifyReceipt(reply, req, cfg.Key) != nil {
		return empty, ErrDenied
	}
	if ctx.Err() != nil {
		return empty, ctx.Err()
	}
	return reply, nil
}
