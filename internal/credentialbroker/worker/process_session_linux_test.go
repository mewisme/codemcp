//go:build linux

package worker

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type sessionTestProcess struct {
	done    chan struct{}
	once    sync.Once
	closed  atomic.Int32
	code    int
	failure error
}

func newSessionTestProcess(code int) *sessionTestProcess {
	return &sessionTestProcess{done: make(chan struct{}), code: code}
}

func (p *sessionTestProcess) Wait(ctx context.Context) (int, error) {
	if p.failure != nil {
		return p.code, p.failure
	}
	select {
	case <-ctx.Done():
		return -1, ctx.Err()
	case <-p.done:
		return p.code, nil
	}
}

func (p *sessionTestProcess) Close(context.Context) error {
	p.once.Do(func() { p.closed.Add(1); close(p.done) })
	return p.failure
}

type sessionGracefulTestProcess struct {
	*sessionTestProcess
	terminated atomic.Int32
	signal     func(context.Context) error
}

func (p *sessionGracefulTestProcess) Terminate(ctx context.Context) error {
	p.terminated.Add(1)
	if p.signal != nil {
		return p.signal(ctx)
	}
	return nil
}

func processEnvelopeFixture(t *testing.T) processLaunchEnvelope {
	t.Helper()
	cfg, req := launchFixture()
	proof, err := NewSignedLaunchGrant(cfg, req, bytes.Repeat([]byte{0x51}, 32))
	if err != nil {
		t.Fatal(err)
	}
	return processLaunchEnvelope{Version: processWireVersion, Operation: OperationLaunch, Request: req, Grant: proof}
}

func processSessionStreams(t *testing.T) (ProcessStreams, *os.File) {
	t.Helper()
	input, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	output, writer, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	errorOutput, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { input.Close(); output.Close(); writer.Close(); errorOutput.Close() })
	if err := output.SetReadDeadline(time.Now().Add(3 * time.Second)); err != nil {
		t.Fatal(err)
	}
	return ProcessStreams{input, writer, errorOutput}, output
}

func processSessionPair(t *testing.T, launch processSessionLaunch) (*net.UnixConn, func() error, <-chan error) {
	t.Helper()
	return processSessionPairContext(t, t.Context(), launch)
}

func processSessionPairContext(t *testing.T, parent context.Context, launch processSessionLaunch) (*net.UnixConn, func() error, <-chan error) {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	client, server := helperPacketPair(t)
	serverPeer, err := helperKernelPeer(server)
	if err != nil {
		t.Fatal(err)
	}
	clientPeer, err := helperKernelPeer(client)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(parent)
	t.Cleanup(cancel)
	done := make(chan error, 1)
	go func() {
		defer server.Close()
		body, files, err := readProcessPacket(server, serverPeer)
		if err == nil {
			err = serveProcessSession(ctx, server, serverPeer, body, files, launch)
		}
		done <- err
	}()
	// The fixture begins after actor admission and does not simulate OS principal separation.
	verify := func() error {
		current, err := helperKernelPeer(client)
		if err != nil || *current != *clientPeer {
			return ErrIdentity
		}
		return nil
	}
	return client, verify, done
}

func waitProcessSession(t *testing.T, done <-chan error) error {
	t.Helper()
	select {
	case err := <-done:
		return err
	case <-time.After(4 * time.Second):
		t.Fatal("process session did not drain")
		return nil
	}
}

func TestProcessSessionBindsStartExitAndTransferredOutput(t *testing.T) {
	backend := newSessionTestProcess(7)
	client, verify, done := processSessionPair(t, func(ctx context.Context, env processLaunchEnvelope, streams ProcessStreams) (ProcessHandle, error) {
		if _, err := streams.Stdout.Write([]byte("worker-output")); err != nil {
			return nil, err
		}
		return backend, nil
	})
	streams, output := processSessionStreams(t)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	process, err := startRemoteProcess(ctx, client, verify, processEnvelopeFixture(t), streams)
	if err != nil {
		t.Fatal(err)
	}
	var data [13]byte
	if _, err := io.ReadFull(output, data[:]); err != nil || string(data[:]) != "worker-output" {
		t.Fatalf("stdio transfer failed: %q %v", data, err)
	}
	select {
	case <-process.done:
		t.Fatal("start acknowledgement masqueraded as process exit")
	default:
	}
	backend.once.Do(func() { close(backend.done) })
	code, err := process.Wait(ctx)
	if err != nil || code != 7 {
		t.Fatalf("exit result lost: code=%d err=%v", code, err)
	}
	if err := waitProcessSession(t, done); err != nil {
		t.Fatal(err)
	}
}

func TestProcessSessionConcurrentCancelWaitsForCleanupReceipt(t *testing.T) {
	backend := newSessionTestProcess(143)
	client, verify, done := processSessionPair(t, func(context.Context, processLaunchEnvelope, ProcessStreams) (ProcessHandle, error) {
		return backend, nil
	})
	streams, _ := processSessionStreams(t)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	process, err := startRemoteProcess(ctx, client, verify, processEnvelopeFixture(t), streams)
	if err != nil {
		t.Fatal(err)
	}
	var group sync.WaitGroup
	for i := 0; i < 12; i++ {
		group.Add(1)
		go func() {
			defer group.Done()
			if err := process.Close(ctx); err != nil {
				t.Error(err)
			}
		}()
	}
	group.Wait()
	if code, err := process.Wait(ctx); err != nil || code != 143 || backend.closed.Load() != 1 {
		t.Fatalf("cleanup not confirmed: code=%d err=%v closes=%d", code, err, backend.closed.Load())
	}
	if err := waitProcessSession(t, done); err != nil {
		t.Fatal(err)
	}
}

func TestProcessSessionDisconnectCancelsItsProcess(t *testing.T) {
	backend := newSessionTestProcess(137)
	client, verify, done := processSessionPair(t, func(context.Context, processLaunchEnvelope, ProcessStreams) (ProcessHandle, error) {
		return backend, nil
	})
	streams, _ := processSessionStreams(t)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	process, err := startRemoteProcess(ctx, client, verify, processEnvelopeFixture(t), streams)
	if err != nil {
		t.Fatal(err)
	}
	client.Close()
	if _, err := process.Wait(ctx); err == nil {
		t.Fatal("disconnect claimed verified cleanup")
	}
	_ = waitProcessSession(t, done)
	if backend.closed.Load() != 1 {
		t.Fatal("disconnected process was not closed")
	}
}

func TestProcessSessionUncertainCleanupCannotReportSuccess(t *testing.T) {
	backend := newSessionTestProcess(-1)
	backend.failure = errors.New("private cleanup detail")
	client, verify, done := processSessionPair(t, func(context.Context, processLaunchEnvelope, ProcessStreams) (ProcessHandle, error) {
		return backend, nil
	})
	streams, _ := processSessionStreams(t)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	process, err := startRemoteProcess(ctx, client, verify, processEnvelopeFixture(t), streams)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := process.Wait(ctx); !errors.Is(err, ErrAccess) || strings.Contains(err.Error(), "private") {
		t.Fatalf("uncertain cleanup misreported: %v", err)
	}
	if err := waitProcessSession(t, done); err != nil {
		t.Fatal(err)
	}
}

func TestProcessSessionKeepsLeaderExitWhenCleanupIsUncertain(t *testing.T) {
	backend := newSessionTestProcess(9)
	backend.failure = errors.New("cleanup incomplete")
	client, verify, done := processSessionPair(t, func(context.Context, processLaunchEnvelope, ProcessStreams) (ProcessHandle, error) {
		return backend, nil
	})
	streams, _ := processSessionStreams(t)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	process, err := startRemoteProcess(ctx, client, verify, processEnvelopeFixture(t), streams)
	if err != nil {
		t.Fatal(err)
	}
	if code, err := process.Wait(ctx); code != 9 || !errors.Is(err, ErrAccess) {
		t.Fatalf("leader exit lost with cleanup uncertainty: code=%d err=%v", code, err)
	}
	if err := waitProcessSession(t, done); err != nil {
		t.Fatal(err)
	}
}

func TestProcessSessionRejectsAlteredCommandBeforeLaunch(t *testing.T) {
	var called atomic.Int32
	client, _, done := processSessionPair(t, func(context.Context, processLaunchEnvelope, ProcessStreams) (ProcessHandle, error) {
		called.Add(1)
		return newSessionTestProcess(0), nil
	})
	envelope := processEnvelopeFixture(t)
	envelope.Request.Arguments[1] = "changed"
	body, err := json.Marshal(envelope)
	if err != nil {
		t.Fatal(err)
	}
	streams, _ := processSessionStreams(t)
	if err := enableProcessCredentials(client); err != nil {
		t.Fatal(err)
	}
	if err := writeProcessPacket(client, body, []*os.File{streams.Stdin, streams.Stdout, streams.Stderr}); err != nil {
		t.Fatal(err)
	}
	if err := waitProcessSession(t, done); !errors.Is(err, ErrGrant) || called.Load() != 0 {
		t.Fatalf("altered launch admitted: err=%v calls=%d", err, called.Load())
	}
}

func TestProcessSessionRejectsCrossExecutionAcknowledgement(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	client, server := helperPacketPair(t)
	peer, err := helperKernelPeer(server)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		defer server.Close()
		body, files, err := readProcessPacket(server, peer)
		defer closeProcessStreamFiles(files)
		if err == nil {
			envelope, decodeErr := decodeProcessLaunch(body)
			err = decodeErr
			if err == nil {
				reply := processReply(envelope, processSessionDigest(body), "started", -1, false)
				reply.ExecutionID = strings.Repeat("b", 32)
				err = writeProcessObject(server, reply)
			}
		}
		done <- err
	}()
	streams, _ := processSessionStreams(t)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	if _, err := startRemoteProcess(ctx, client, func() error { return nil }, processEnvelopeFixture(t), streams); err == nil {
		t.Fatal("another execution's acknowledgement was accepted")
	}
	if err := waitProcessSession(t, done); err != nil {
		t.Fatal(err)
	}
}

func TestProcessSessionMissingExitCodeCannotClaimSuccess(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	client, server := helperPacketPair(t)
	peer, err := helperKernelPeer(server)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		defer server.Close()
		body, files, err := readProcessPacket(server, peer)
		defer closeProcessStreamFiles(files)
		if err == nil {
			envelope, decodeErr := decodeProcessLaunch(body)
			err = decodeErr
			if err == nil {
				digest := processSessionDigest(body)
				err = writeProcessObject(server, processReply(envelope, digest, "started", -1, false))
				if err == nil {
					err = writeProcessObject(server, map[string]any{"version": processWireVersion, "execution_id": envelope.Request.ExecutionID,
						"request_digest": digest, "state": "exited", "cleanup_confirmed": true})
				}
			}
		}
		done <- err
	}()
	streams, _ := processSessionStreams(t)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	process, err := startRemoteProcess(ctx, client, func() error { return nil }, processEnvelopeFixture(t), streams)
	if err != nil {
		t.Fatal(err)
	}
	if code, err := process.Wait(ctx); err == nil || code == 0 {
		t.Fatalf("missing exit code became success: code=%d err=%v", code, err)
	}
	if err := waitProcessSession(t, done); err != nil {
		t.Fatal(err)
	}
}

func TestProcessSessionFailedStartupClosesReturnedProcess(t *testing.T) {
	backend := newSessionTestProcess(137)
	client, verify, done := processSessionPair(t, func(context.Context, processLaunchEnvelope, ProcessStreams) (ProcessHandle, error) {
		return backend, errors.New("startup state uncertain")
	})
	streams, _ := processSessionStreams(t)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	if process, err := startRemoteProcess(ctx, client, verify, processEnvelopeFixture(t), streams); err == nil || process != nil {
		t.Fatal("failed startup was acknowledged")
	}
	if err := waitProcessSession(t, done); !errors.Is(err, ErrAccess) {
		t.Fatal(err)
	}
	if backend.closed.Load() != 1 {
		t.Fatal("startup failure retained a returned process")
	}
}

func TestProcessSessionGracefulTerminationAcknowledgesSignalWithoutClaimingExit(t *testing.T) {
	backend := &sessionGracefulTestProcess{sessionTestProcess: newSessionTestProcess(23)}
	client, verify, done := processSessionPair(t, func(context.Context, processLaunchEnvelope, ProcessStreams) (ProcessHandle, error) {
		return backend, nil
	})
	streams, _ := processSessionStreams(t)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	process, err := startRemoteProcess(ctx, client, verify, processEnvelopeFixture(t), streams)
	if err != nil {
		t.Fatal(err)
	}
	var calls sync.WaitGroup
	for range 12 {
		calls.Go(func() {
			if err := process.Terminate(ctx); err != nil {
				t.Error(err)
			}
		})
	}
	calls.Wait()
	if backend.terminated.Load() != 1 || backend.closed.Load() != 0 {
		t.Fatalf("graceful request duplicated or forced: signals=%d closes=%d", backend.terminated.Load(), backend.closed.Load())
	}
	select {
	case <-process.done:
		t.Fatal("signal acknowledgement became an exit receipt")
	default:
	}
	backend.once.Do(func() { close(backend.done) })
	if code, err := process.Wait(ctx); err != nil || code != 23 {
		t.Fatalf("graceful exit evidence lost: code=%d err=%v", code, err)
	}
	if err := waitProcessSession(t, done); err != nil {
		t.Fatal(err)
	}
}

func TestProcessSessionGracefulDenialNeverFallsBackToForcedCleanup(t *testing.T) {
	for _, unsupported := range []bool{false, true} {
		t.Run(strconv.FormatBool(unsupported), func(t *testing.T) {
			backend := &sessionGracefulTestProcess{sessionTestProcess: newSessionTestProcess(137), signal: func(context.Context) error {
				return errors.New("private signal failure")
			}}
			client, verify, done := processSessionPair(t, func(context.Context, processLaunchEnvelope, ProcessStreams) (ProcessHandle, error) {
				if unsupported {
					return backend.sessionTestProcess, nil
				}
				return backend, nil
			})
			streams, _ := processSessionStreams(t)
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			process, err := startRemoteProcess(ctx, client, verify, processEnvelopeFixture(t), streams)
			if err != nil {
				t.Fatal(err)
			}
			if err := process.Terminate(ctx); !errors.Is(err, ErrAccess) || strings.Contains(err.Error(), "private") {
				t.Fatalf("graceful denial was not redacted: %v", err)
			}
			if backend.closed.Load() != 0 {
				t.Fatal("graceful denial forced the process closed")
			}
			select {
			case <-process.done:
				t.Fatal("graceful denial closed the session")
			default:
			}
			if err := process.Close(ctx); err != nil {
				t.Fatal(err)
			}
			if code, err := process.Wait(ctx); err != nil || code != 137 || backend.closed.Load() != 1 {
				t.Fatalf("explicit force lost cleanup: code=%d err=%v closes=%d", code, err, backend.closed.Load())
			}
			if err := waitProcessSession(t, done); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestProcessSessionGracefulCallerCancellationKeepsSessionAndPendingAcknowledgement(t *testing.T) {
	entered, release := make(chan struct{}), make(chan struct{})
	backend := &sessionGracefulTestProcess{sessionTestProcess: newSessionTestProcess(23), signal: func(ctx context.Context) error {
		close(entered)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-release:
			return nil
		}
	}}
	client, verify, done := processSessionPair(t, func(context.Context, processLaunchEnvelope, ProcessStreams) (ProcessHandle, error) {
		return backend, nil
	})
	streams, _ := processSessionStreams(t)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	process, err := startRemoteProcess(ctx, client, verify, processEnvelopeFixture(t), streams)
	if err != nil {
		t.Fatal(err)
	}
	signalCtx, stop := context.WithCancel(ctx)
	signalResult := make(chan error, 1)
	go func() { signalResult <- process.Terminate(signalCtx) }()
	select {
	case <-entered:
	case <-ctx.Done():
		t.Fatal("graceful request never reached backend")
	}
	stop()
	if err := waitProcessSession(t, signalResult); !errors.Is(err, context.Canceled) {
		t.Fatalf("caller cancellation lost: %v", err)
	}
	if backend.closed.Load() != 0 {
		t.Fatal("graceful caller cancellation forced cleanup")
	}
	close(release)
	if err := process.Terminate(ctx); err != nil || backend.terminated.Load() != 1 {
		t.Fatalf("pending signal acknowledgement lost or signal repeated: %v", err)
	}
	backend.once.Do(func() { close(backend.done) })
	if code, err := process.Wait(ctx); err != nil || code != 23 {
		t.Fatalf("exit after graceful caller cancellation lost: code=%d err=%v", code, err)
	}
	if err := waitProcessSession(t, done); err != nil {
		t.Fatal(err)
	}
}

func TestProcessSessionForcedCancelDoesNotWaitForGracefulAcknowledgement(t *testing.T) {
	entered := make(chan struct{})
	backend := &sessionGracefulTestProcess{sessionTestProcess: newSessionTestProcess(137), signal: func(ctx context.Context) error {
		close(entered)
		<-ctx.Done()
		return ctx.Err()
	}}
	client, verify, done := processSessionPair(t, func(context.Context, processLaunchEnvelope, ProcessStreams) (ProcessHandle, error) {
		return backend, nil
	})
	streams, _ := processSessionStreams(t)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	process, err := startRemoteProcess(ctx, client, verify, processEnvelopeFixture(t), streams)
	if err != nil {
		t.Fatal(err)
	}
	signalResult := make(chan error, 1)
	go func() { signalResult <- process.Terminate(ctx) }()
	select {
	case <-entered:
	case <-ctx.Done():
		t.Fatal("graceful request never reached backend")
	}
	var calls sync.WaitGroup
	for range 12 {
		calls.Go(func() {
			if err := process.Close(ctx); err != nil {
				t.Error(err)
			}
		})
	}
	calls.Wait()
	_ = waitProcessSession(t, signalResult)
	if code, err := process.Wait(ctx); err != nil || code != 137 || backend.closed.Load() != 1 {
		t.Fatalf("force blocked or lost receipt: code=%d err=%v closes=%d", code, err, backend.closed.Load())
	}
	if err := waitProcessSession(t, done); err != nil {
		t.Fatal(err)
	}
}

func TestProcessSessionGracefulTerminationTraversesProxyAndHelperSessions(t *testing.T) {
	backend := &sessionGracefulTestProcess{sessionTestProcess: newSessionTestProcess(23)}
	helper, verifyHelper, helperDone := processSessionPair(t, func(context.Context, processLaunchEnvelope, ProcessStreams) (ProcessHandle, error) {
		return backend, nil
	})
	client, verify, brokerDone := processSessionPair(t, func(ctx context.Context, envelope processLaunchEnvelope, streams ProcessStreams) (ProcessHandle, error) {
		return startRemoteProcess(ctx, helper, verifyHelper, envelope, streams)
	})
	streams, _ := processSessionStreams(t)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	process, err := startRemoteProcess(ctx, client, verify, processEnvelopeFixture(t), streams)
	if err != nil {
		t.Fatal(err)
	}
	if err := process.Terminate(ctx); err != nil || backend.terminated.Load() != 1 || backend.closed.Load() != 0 {
		t.Fatalf("proxy changed graceful control: err=%v signals=%d closes=%d", err, backend.terminated.Load(), backend.closed.Load())
	}
	backend.once.Do(func() { close(backend.done) })
	if code, err := process.Wait(ctx); err != nil || code != 23 {
		t.Fatalf("proxy lost exit evidence: code=%d err=%v", code, err)
	}
	if err := waitProcessSession(t, brokerDone); err != nil {
		t.Fatal(err)
	}
	if err := waitProcessSession(t, helperDone); err != nil {
		t.Fatal(err)
	}
}

func TestProcessSessionRejectsUnboundGracefulControlAndRetainsForcedCleanup(t *testing.T) {
	for name, mutate := range map[string]func(*processSessionControl){
		"version":   func(c *processSessionControl) { c.Version++ },
		"execution": func(c *processSessionControl) { c.ExecutionID = strings.Repeat("e", 32) },
		"digest":    func(c *processSessionControl) { c.RequestDigest = strings.Repeat("f", 64) },
	} {
		t.Run(name, func(t *testing.T) {
			backend := &sessionGracefulTestProcess{sessionTestProcess: newSessionTestProcess(137)}
			client, verify, done := processSessionPair(t, func(context.Context, processLaunchEnvelope, ProcessStreams) (ProcessHandle, error) {
				return backend, nil
			})
			streams, _ := processSessionStreams(t)
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			process, err := startRemoteProcess(ctx, client, verify, processEnvelopeFixture(t), streams)
			if err != nil {
				t.Fatal(err)
			}
			control := processSessionControl{Version: processWireVersion, ExecutionID: process.execution, RequestDigest: process.digest, Operation: "terminate"}
			mutate(&control)
			if err := writeProcessObject(client, control); err != nil {
				t.Fatal(err)
			}
			_, _ = process.Wait(ctx)
			_ = waitProcessSession(t, done)
			if backend.terminated.Load() != 0 || backend.closed.Load() != 1 {
				t.Fatalf("unbound signal admitted or cleanup lost: signals=%d closes=%d", backend.terminated.Load(), backend.closed.Load())
			}
		})
	}
}

func TestProcessSessionShutdownAndDisconnectDrainPendingGracefulRequest(t *testing.T) {
	for _, disconnect := range []bool{false, true} {
		t.Run(strconv.FormatBool(disconnect), func(t *testing.T) {
			serverCtx, shutdown := context.WithCancel(t.Context())
			defer shutdown()
			entered := make(chan struct{})
			backend := &sessionGracefulTestProcess{sessionTestProcess: newSessionTestProcess(137), signal: func(ctx context.Context) error {
				close(entered)
				<-ctx.Done()
				return ctx.Err()
			}}
			client, verify, done := processSessionPairContext(t, serverCtx, func(context.Context, processLaunchEnvelope, ProcessStreams) (ProcessHandle, error) {
				return backend, nil
			})
			streams, _ := processSessionStreams(t)
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			process, err := startRemoteProcess(ctx, client, verify, processEnvelopeFixture(t), streams)
			if err != nil {
				t.Fatal(err)
			}
			signalResult := make(chan error, 1)
			go func() { signalResult <- process.Terminate(ctx) }()
			select {
			case <-entered:
			case <-ctx.Done():
				t.Fatal("graceful request never reached backend")
			}
			if disconnect {
				_ = client.Close()
			} else {
				shutdown()
			}
			_ = waitProcessSession(t, signalResult)
			code, err := process.Wait(ctx)
			if disconnect && err == nil || !disconnect && (err != nil || code != 137) {
				t.Fatalf("shutdown cleanup receipt misreported: code=%d err=%v", code, err)
			}
			_ = waitProcessSession(t, done)
			if backend.closed.Load() != 1 {
				t.Fatal("pending graceful request prevented shutdown cleanup")
			}
		})
	}
}

func TestProcessSessionRejectsUnboundGracefulAcknowledgement(t *testing.T) {
	for name, mutate := range map[string]func(*processSessionReply){
		"version":   func(r *processSessionReply) { r.Version++ },
		"execution": func(r *processSessionReply) { r.ExecutionID = strings.Repeat("e", 32) },
		"digest":    func(r *processSessionReply) { r.RequestDigest = strings.Repeat("f", 64) },
		"exit":      func(r *processSessionReply) { r.ExitCode = 0 },
		"cleanup":   func(r *processSessionReply) { r.CleanupConfirmed = true },
	} {
		t.Run(name, func(t *testing.T) {
			t.Setenv("CM_CONFIG_DIR", t.TempDir())
			client, server := helperPacketPair(t)
			peer, err := helperKernelPeer(server)
			if err != nil {
				t.Fatal(err)
			}
			done := make(chan error, 1)
			go func() {
				defer server.Close()
				body, files, err := readProcessPacket(server, peer)
				defer closeProcessStreamFiles(files)
				if err != nil {
					done <- err
					return
				}
				envelope, err := decodeProcessLaunch(body)
				if err != nil {
					done <- err
					return
				}
				digest := processSessionDigest(body)
				if err := writeProcessObject(server, processReply(envelope, digest, "started", -1, false)); err != nil {
					done <- err
					return
				}
				controlBody, received, err := readProcessPacket(server, peer)
				closeProcessStreamFiles(received)
				var control processSessionControl
				if err != nil || len(received) != 0 || decodeProcessObject(controlBody, &control) != nil ||
					control != (processSessionControl{Version: processWireVersion, ExecutionID: envelope.Request.ExecutionID, RequestDigest: digest, Operation: "terminate"}) {
					done <- ErrGrant
					return
				}
				reply := processReply(envelope, digest, "terminate_sent", -1, false)
				mutate(&reply)
				done <- writeProcessObject(server, reply)
			}()
			streams, _ := processSessionStreams(t)
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			process, err := startRemoteProcess(ctx, client, func() error { return nil }, processEnvelopeFixture(t), streams)
			if err != nil {
				t.Fatal(err)
			}
			if err := process.Terminate(ctx); !errors.Is(err, ErrAccess) {
				t.Fatalf("unbound signal acknowledgement accepted: %v", err)
			}
			if _, err := process.Wait(ctx); !errors.Is(err, ErrAccess) {
				t.Fatalf("unbound signal acknowledgement became an exit receipt: %v", err)
			}
			if err := waitProcessSession(t, done); err != nil {
				t.Fatal(err)
			}
		})
	}
}
