//go:build linux

package worker

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

type processSessionLaunch func(context.Context, processLaunchEnvelope, ProcessStreams) (ProcessHandle, error)

type processSessionWriter struct {
	conn     *net.UnixConn
	mu       sync.Mutex
	finished bool
}

func (w *processSessionWriter) write(reply processSessionReply) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.finished {
		return nil
	}
	if reply.State == "exited" || reply.State == "uncertain" || reply.State == "denied" {
		w.finished = true
	}
	if err := w.conn.SetWriteDeadline(time.Now().Add(helperDeadline)); err != nil {
		return err
	}
	return writeProcessObject(w.conn, reply)
}

func enableProcessCredentials(conn *net.UnixConn) error {
	if conn == nil {
		return ErrIdentity
	}
	raw, err := conn.SyscallConn()
	if err != nil {
		return err
	}
	var optionErr error
	if err := raw.Control(func(fd uintptr) {
		optionErr = unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_PASSCRED, 1)
	}); err != nil {
		return err
	}
	return optionErr
}

func closeProcessStreamFiles(files []*os.File) {
	for _, file := range files {
		if file != nil {
			_ = file.Close()
		}
	}
}

func writeProcessObject(conn *net.UnixConn, value any) error {
	body, err := json.Marshal(value)
	if err != nil {
		return ErrGrant
	}
	return writeProcessPacket(conn, body, nil)
}

func serveProcessSession(ctx context.Context, conn *net.UnixConn, peer *unix.Ucred, body []byte, files []*os.File, launch processSessionLaunch) error {
	defer closeProcessStreamFiles(files)
	if ctx == nil || ctx.Err() != nil || conn == nil || peer == nil || launch == nil || len(files) != 3 {
		return ErrGrant
	}
	envelope, err := decodeProcessLaunch(body)
	if err != nil {
		return err
	}
	streams := ProcessStreams{Stdin: files[0], Stdout: files[1], Stderr: files[2]}
	if err := validateProcessStreams(streams); err != nil {
		return err
	}
	digest := processSessionDigest(body)
	session, cancel := context.WithCancel(ctx)
	writer := &processSessionWriter{conn: conn}
	monitorDone := make(chan struct{})
	terminateRequested := make(chan struct{})
	var terminateDone chan struct{}
	var process ProcessHandle
	if err := conn.SetDeadline(time.Time{}); err != nil {
		cancel()
		return err
	}
	go func() {
		defer close(monitorDone)
		defer cancel()
		requested := false
		for {
			controlBody, received, err := readProcessPacket(conn, peer)
			closeProcessStreamFiles(received)
			if err != nil || len(received) != 0 {
				return
			}
			var control processSessionControl
			if decodeProcessObject(controlBody, &control) != nil || control.Version != processWireVersion ||
				control.ExecutionID != envelope.Request.ExecutionID || control.RequestDigest != digest {
				return
			}
			switch control.Operation {
			case "cancel":
				return
			case "terminate":
				if !requested {
					close(terminateRequested)
					requested = true
				}
			default:
				return
			}
		}
	}()
	defer func() {
		cancel()
		_ = conn.Close()
		if process != nil {
			cleanup, stop := context.WithTimeout(context.Background(), 5*time.Second)
			_ = process.Close(cleanup)
			stop()
		}
		<-monitorDone
		if terminateDone != nil {
			<-terminateDone
		}
	}()
	startup := time.AfterFunc(helperDeadline, func() {
		cancel()
		_ = conn.Close()
	})
	defer startup.Stop()
	process, err = launch(session, envelope, streams)
	closeProcessStreamFiles(files)
	if err != nil || process == nil {
		_ = writer.write(processReply(envelope, digest, "denied", -1, false))
		return ErrAccess
	}
	if err := writer.write(processReply(envelope, digest, "started", -1, false)); err != nil {
		return err
	}
	startup.Stop()
	terminateDone = make(chan struct{})
	go func() {
		defer close(terminateDone)
		select {
		case <-session.Done():
			return
		case <-terminateRequested:
		}
		state := "terminate_denied"
		if terminator, ok := process.(ProcessTerminator); ok {
			signalCtx, stop := context.WithTimeout(session, helperDeadline)
			if terminator.Terminate(signalCtx) == nil {
				state = "terminate_sent"
			}
			stop()
		}
		if session.Err() == nil {
			_ = writer.write(processReply(envelope, digest, state, -1, false))
		}
	}()
	code, waitErr := process.Wait(session)
	if waitErr != nil {
		cleanup, stop := context.WithTimeout(context.Background(), 5*time.Second)
		closeErr := process.Close(cleanup)
		code, waitErr = process.Wait(cleanup)
		stop()
		if closeErr != nil {
			waitErr = closeErr
		}
	}
	state := "exited"
	if waitErr != nil {
		state = "uncertain"
	}
	return writer.write(processReply(envelope, digest, state, code, waitErr == nil))
}

type RemoteWorkerProcess struct {
	conn             *net.UnixConn
	peer             *unix.Ucred
	verify           func() error
	execution        string
	digest           string
	done             chan struct{}
	cancelOnce       sync.Once
	writeGate        chan struct{}
	terminateOnce    sync.Once
	terminateDone    chan struct{}
	mu               sync.Mutex
	terminateStarted bool
	terminateReplied bool
	terminateErr     error
	exitCode         int
	err              error
}

func startRemoteProcess(ctx context.Context, conn *net.UnixConn, verify func() error, envelope processLaunchEnvelope, streams ProcessStreams) (*RemoteWorkerProcess, error) {
	if ctx == nil || ctx.Err() != nil || conn == nil || verify == nil {
		return nil, ErrGrant
	}
	failed := true
	defer func() {
		if failed {
			_ = conn.Close()
		}
	}()
	if err := validateProcessStreams(streams); err != nil {
		return nil, err
	}
	body, err := json.Marshal(envelope)
	if err != nil {
		return nil, ErrGrant
	}
	if _, err := decodeProcessLaunch(body); err != nil {
		return nil, err
	}
	if verify() != nil || enableProcessCredentials(conn) != nil {
		return nil, ErrIdentity
	}
	peer, err := helperKernelPeer(conn)
	if err != nil {
		return nil, err
	}
	deadline := time.Now().Add(helperDeadline)
	if limit, ok := ctx.Deadline(); ok && limit.Before(deadline) {
		deadline = limit
	}
	if err := conn.SetDeadline(deadline); err != nil {
		return nil, err
	}
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	if err := writeProcessPacket(conn, body, []*os.File{streams.Stdin, streams.Stdout, streams.Stderr}); err != nil {
		return nil, err
	}
	replyBody, files, err := readProcessPacket(conn, peer)
	defer closeProcessStreamFiles(files)
	if err != nil || len(files) != 0 || verify() != nil {
		return nil, ErrIdentity
	}
	reply := processSessionReply{ExitCode: -2}
	digest := processSessionDigest(body)
	if decodeProcessObject(replyBody, &reply) != nil || !validProcessReply(reply, envelope.Request.ExecutionID, digest) || reply.State != "started" {
		return nil, ErrAccess
	}
	if err := conn.SetDeadline(time.Time{}); err != nil {
		return nil, err
	}
	process := &RemoteWorkerProcess{conn: conn, peer: peer, verify: verify, execution: envelope.Request.ExecutionID,
		digest: digest, done: make(chan struct{}), writeGate: make(chan struct{}, 1), terminateDone: make(chan struct{}), exitCode: -1}
	failed = false
	go process.readExit()
	go func() {
		select {
		case <-ctx.Done():
			cleanup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = process.Close(cleanup)
		case <-process.done:
		}
	}()
	return process, nil
}

func (p *RemoteWorkerProcess) readExit() {
	code, result := -1, error(ErrAccess)
	for {
		body, files, err := readProcessPacket(p.conn, p.peer)
		closeProcessStreamFiles(files)
		if err != nil || len(files) != 0 || p.verify() != nil {
			break
		}
		reply := processSessionReply{ExitCode: -2}
		if decodeProcessObject(body, &reply) != nil {
			break
		}
		if reply.State == "terminate_sent" || reply.State == "terminate_denied" {
			p.mu.Lock()
			valid := p.terminateStarted && !p.terminateReplied && reply.Version == processWireVersion &&
				reply.ExecutionID == p.execution && reply.RequestDigest == p.digest && reply.ExitCode == -1 && !reply.CleanupConfirmed
			if valid {
				p.terminateReplied = true
				if reply.State == "terminate_denied" {
					p.terminateErr = ErrAccess
				}
				close(p.terminateDone)
			}
			p.mu.Unlock()
			if !valid {
				break
			}
			continue
		}
		if validProcessReply(reply, p.execution, p.digest) && (reply.State == "exited" || reply.State == "uncertain") {
			code = reply.ExitCode
			if reply.State == "exited" {
				result = nil
			}
		}
		break
	}
	p.mu.Lock()
	p.exitCode, p.err = code, result
	p.mu.Unlock()
	_ = p.conn.Close()
	close(p.done)
}

func (p *RemoteWorkerProcess) Wait(ctx context.Context) (int, error) {
	if p == nil || p.done == nil || ctx == nil {
		return -1, ErrAccess
	}
	select {
	case <-ctx.Done():
		return -1, ctx.Err()
	case <-p.done:
		p.mu.Lock()
		defer p.mu.Unlock()
		return p.exitCode, p.err
	}
}

func (p *RemoteWorkerProcess) Close(ctx context.Context) error {
	if p == nil || p.conn == nil || p.done == nil || ctx == nil {
		return ErrAccess
	}
	select {
	case <-p.done:
		_, err := p.Wait(ctx)
		return err
	default:
	}
	p.cancelOnce.Do(func() {
		go func() {
			cleanup, cancel := context.WithTimeout(context.Background(), helperDeadline)
			defer cancel()
			if p.sendControl(cleanup, "cancel") != nil {
				_ = p.conn.Close()
			}
		}()
	})
	_, err := p.Wait(ctx)
	if err != nil {
		_ = p.conn.Close()
	}
	return err
}

func (p *RemoteWorkerProcess) sendControl(ctx context.Context, operation string) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-p.done:
		return nil
	case p.writeGate <- struct{}{}:
	}
	defer func() { <-p.writeGate }()
	if err := ctx.Err(); err != nil {
		return err
	}
	if p.verify() != nil {
		return ErrIdentity
	}
	deadline := time.Now().Add(helperDeadline)
	if limit, ok := ctx.Deadline(); ok && limit.Before(deadline) {
		deadline = limit
	}
	if err := p.conn.SetWriteDeadline(deadline); err != nil {
		return err
	}
	defer p.conn.SetWriteDeadline(time.Time{})
	return writeProcessObject(p.conn, processSessionControl{
		Version: processWireVersion, ExecutionID: p.execution, RequestDigest: p.digest, Operation: operation,
	})
}

func (p *RemoteWorkerProcess) Terminate(ctx context.Context) error {
	if p == nil || p.conn == nil || p.done == nil || p.terminateDone == nil || ctx == nil {
		return ErrAccess
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	select {
	case <-p.done:
		_, err := p.Wait(ctx)
		return err
	default:
	}
	p.terminateOnce.Do(func() {
		p.mu.Lock()
		p.terminateStarted = true
		p.mu.Unlock()
		go func() {
			signalCtx, cancel := context.WithTimeout(context.Background(), helperDeadline)
			defer cancel()
			if err := p.sendControl(signalCtx, "terminate"); err != nil {
				p.mu.Lock()
				if !p.terminateReplied {
					p.terminateReplied = true
					p.terminateErr = err
					close(p.terminateDone)
				}
				p.mu.Unlock()
			}
		}()
	})
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-p.terminateDone:
		p.mu.Lock()
		defer p.mu.Unlock()
		return p.terminateErr
	case <-p.done:
		_, err := p.Wait(ctx)
		return err
	}
}

var _ ProcessHandle = (*RemoteWorkerProcess)(nil)
var _ ProcessTerminator = (*RemoteWorkerProcess)(nil)
