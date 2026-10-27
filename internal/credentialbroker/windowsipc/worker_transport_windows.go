//go:build windows

package windowsipc

import (
	"context"
	"errors"
	"time"

	"golang.org/x/sys/windows"
)

func CallWorker(ctx context.Context, cfg Config, req WorkerRequest) (Receipt, error) {
	if ctx == nil {
		return Receipt{}, ErrDenied
	}
	p, err := identities(cfg)
	if err != nil {
		return Receipt{}, err
	}
	if ensureCurrentSID(p.controller) != nil || verifyWorkerTransportRequest(req, cfg) != nil {
		return Receipt{}, ErrDenied
	}
	ctx, cancel := context.WithTimeout(ctx, IOTimeout)
	defer cancel()
	path, err := windows.UTF16PtrFromString(cfg.PipeName)
	if err != nil {
		return Receipt{}, ErrDenied
	}
	var handle windows.Handle
	for {
		if err := ctx.Err(); err != nil {
			return Receipt{}, err
		}
		handle, err = windows.CreateFile(path, clientRights, 0, nil, windows.OPEN_EXISTING,
			windows.FILE_FLAG_OVERLAPPED|windows.SECURITY_SQOS_PRESENT|windows.SECURITY_IMPERSONATION, 0)
		if err == nil {
			break
		}
		if !errors.Is(err, windows.ERROR_PIPE_BUSY) && !errors.Is(err, windows.ERROR_FILE_NOT_FOUND) {
			return Receipt{}, ErrDenied
		}
		select {
		case <-ctx.Done():
			return Receipt{}, ctx.Err()
		case <-time.After(25 * time.Millisecond):
		}
	}
	defer windows.CloseHandle(handle)
	sd, err := windows.GetSecurityInfo(handle, windows.SE_KERNEL_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil || verifyDescriptor(sd, p, false) != nil || verifyPeerProcess(handle, p.broker, true) != nil {
		return Receipt{}, ErrDenied
	}
	var brokerPID uint32
	if windows.GetNamedPipeServerProcessId(handle, &brokerPID) != nil ||
		verifyBrokerService(cfg.ServiceName, p.broker, brokerPID, cfg.BrokerImageSHA256) != nil {
		return Receipt{}, ErrDenied
	}
	conn := &pipeConn{handle: handle, ctx: ctx}
	if writeFrameLimit(conn, req, MaxWorkerFrameBytes) != nil {
		if ctx.Err() != nil {
			return Receipt{}, ctx.Err()
		}
		return Receipt{}, ErrDenied
	}
	data, err := readFrame(conn)
	if err != nil {
		if ctx.Err() != nil {
			return Receipt{}, ctx.Err()
		}
		return Receipt{}, ErrDenied
	}
	if verifyPeerProcess(handle, p.broker, true) != nil ||
		verifyBrokerService(cfg.ServiceName, p.broker, brokerPID, cfg.BrokerImageSHA256) != nil {
		return Receipt{}, ErrDenied
	}
	receipt, err := decodeReceipt(data)
	if err != nil || VerifyWorkerReceipt(receipt, req, cfg.Key) != nil {
		return Receipt{}, ErrDenied
	}
	if err := ctx.Err(); err != nil {
		return Receipt{}, err
	}
	return receipt, nil
}
