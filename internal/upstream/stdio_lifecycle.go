package upstream

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	tracepkg "go.mewis.me/codemcp/internal/trace"
)

const (
	maxStdioStderrBytes = 32 << 10
	maxStdioFrameBytes  = 32 << 20
	stdioGracePeriod    = 500 * time.Millisecond
	stdioReapDeadline   = 3 * time.Second
)

// An upstream can write stderr continuously without consuming an unbounded
// amount of memory. All writes and diagnostic snapshots share one lock.
type boundedStderr struct {
	mu        sync.Mutex
	data      []byte
	truncated bool
}

func (b *boundedStderr) Write(p []byte) (int, error) {
	n := len(p)
	b.mu.Lock()
	defer b.mu.Unlock()
	if n >= maxStdioStderrBytes {
		b.data = append(b.data[:0], p[n-maxStdioStderrBytes:]...)
		b.truncated = true
		return n, nil
	}
	if overflow := len(b.data) + n - maxStdioStderrBytes; overflow > 0 {
		copy(b.data, b.data[overflow:])
		b.data = b.data[:len(b.data)-overflow]
		b.truncated = true
	}
	b.data = append(b.data, p...)
	return n, nil
}

func (b *boundedStderr) snapshot() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.truncated {
		return "[upstream stderr truncated to last 32 KiB] " + string(b.data)
	}
	return string(b.data)
}

type stdioResponse struct {
	response rpcResponse
	err      error
}

type stdioCloseResult struct {
	err      error
	forced   bool
	exitCode int
}

// Exactly one goroutine owns cmd.Wait. Closing a request or cancelling a
// connection can never launch a second concurrent waiter for the same child.
func (t *stdioTransport) reap() {
	err := t.cmd.Wait()
	t.processMu.Lock()
	t.processErr = err
	t.processMu.Unlock()
	close(t.processDone)
}

// One reader owns stdout for the entire child lifetime. Malformed events,
// notifications, and late replies for a cancelled request are ignored; frame
// size and queued reply memory remain bounded.
func (t *stdioTransport) readResponses() {
	defer close(t.responses)
	scanner := bufio.NewScanner(t.stdout)
	scanner.Buffer(make([]byte, 64<<10), maxStdioFrameBytes)
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		var response rpcResponse
		if json.Unmarshal(line, &response) != nil || len(response.ID) == 0 {
			continue
		}
		id := t.activeID.Load()
		if id == 0 || rawID(response.ID) != strconv.FormatInt(id, 10) {
			continue
		}
		select {
		case t.responses <- stdioResponse{response: response}:
		default:
			// Only one request can be in flight; a second response must not
			// obstruct shutdown if a peer violates JSON-RPC framing.
		}
	}
	err := scanner.Err()
	if err == nil {
		err = io.EOF
	}
	select {
	case t.responses <- stdioResponse{err: t.withStderr(err)}:
	default:
	}
}

func (t *stdioTransport) acquire(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.requestPermit:
		if t.closed.Load() {
			t.requestPermit <- struct{}{}
			return errors.New("upstream stdio connection is closed")
		}
		return nil
	}
}

func (t *stdioTransport) write(ctx context.Context, data []byte) error {
	done := make(chan error, 1)
	go func() {
		_, err := t.stdin.Write(append(data, '\n'))
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			return t.withStderr(err)
		}
		return nil
	case <-ctx.Done():
		// The native write can ignore cancellation while the subprocess
		// stops reading stdin. Closing the child and its pipe eventually
		// unblocks the only outstanding writer.
		_ = t.close(ctx)
		return ctx.Err()
	}
}

func (t *stdioTransport) notify(ctx context.Context, data []byte) error {
	if err := t.acquire(ctx); err != nil {
		return err
	}
	defer func() { t.requestPermit <- struct{}{} }()
	return t.write(ctx, data)
}

func (t *stdioTransport) exchange(ctx context.Context, data []byte, id int64) (rpcResponse, error) {
	if err := t.acquire(ctx); err != nil {
		return rpcResponse{}, err
	}
	defer func() { t.requestPermit <- struct{}{} }()
	t.activeID.Store(id)
	defer t.activeID.Store(0)
	if err := t.write(ctx, data); err != nil {
		return rpcResponse{}, err
	}
	for {
		select {
		case <-ctx.Done():
			_ = t.close(ctx)
			return rpcResponse{}, ctx.Err()
		case response, ok := <-t.responses:
			if !ok {
				return rpcResponse{}, t.withStderr(io.EOF)
			}
			if response.err != nil {
				_ = t.close(ctx)
				return rpcResponse{}, response.err
			}
			if rawID(response.response.ID) == strconv.FormatInt(id, 10) {
				return response.response, nil
			}
		}
	}
}

func (t *stdioTransport) closeManaged(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	pid := 0
	if t.cmd != nil && t.cmd.Process != nil {
		pid = t.cmd.Process.Pid
	}
	span := tracepkg.Start(ctx, "UPSTREAM", "upstream.stdio.close", "Closing upstream stdio process",
		tracepkg.String("server", t.server), tracepkg.Int("pid", pid),
		tracepkg.Int64("uptime_ms", time.Since(t.started).Milliseconds()))
	t.closeOnce.Do(func() {
		t.closed.Store(true)
		go func() {
			t.closeResult = t.stopProcess()
			close(t.closeDone)
		}()
	})
	select {
	case <-ctx.Done():
		span.FailMessage("Upstream stdio close deadline reached; reaper continues", ctx.Err(),
			tracepkg.Int("exit_code", -1), tracepkg.Bool("forced", true))
		return ctx.Err()
	case <-t.closeDone:
		result := t.closeResult
		if result.err != nil {
			span.FailMessage("Upstream stdio close failed", result.err,
				tracepkg.Int("exit_code", result.exitCode), tracepkg.Bool("forced", result.forced))
			return result.err
		}
		span.EndMessage("Upstream stdio process stopped",
			tracepkg.Int("exit_code", result.exitCode), tracepkg.Bool("forced", result.forced))
		return nil
	}
}

func (t *stdioTransport) stopProcess() stdioCloseResult {
	result := stdioCloseResult{exitCode: -1}
	if t.stdin != nil {
		_ = t.stdin.Close()
	}
	if t.cmd == nil || t.cmd.Process == nil {
		if t.stdoutPipe != nil {
			_ = t.stdoutPipe.Close()
		}
		return result
	}
	select {
	case <-t.processDone:
		return t.stoppedResult(false)
	default:
	}
	_ = t.cmd.Process.Signal(os.Interrupt)
	timer := time.NewTimer(stdioGracePeriod)
	defer timer.Stop()
	select {
	case <-t.processDone:
		return t.stoppedResult(false)
	case <-timer.C:
		result.forced = true
	}
	if err := t.cmd.Process.Kill(); err != nil && !errors.Is(err, os.ErrProcessDone) {
		result.err = fmt.Errorf("kill upstream stdio process: %w", err)
	}
	deadline := time.NewTimer(stdioReapDeadline)
	defer deadline.Stop()
	select {
	case <-t.processDone:
		stopped := t.stoppedResult(result.forced)
		stopped.err = errors.Join(result.err, stopped.err)
		return stopped
	case <-deadline.C:
		if t.stdoutPipe != nil {
			_ = t.stdoutPipe.Close()
		}
		result.err = errors.Join(result.err, errors.New("upstream stdio process reaping timed out"))
		return result
	}
}

func (t *stdioTransport) stoppedResult(forced bool) stdioCloseResult {
	if t.stdoutPipe != nil {
		_ = t.stdoutPipe.Close()
	}
	result := stdioCloseResult{forced: forced}
	if t.cmd != nil && t.cmd.ProcessState != nil {
		result.exitCode = t.cmd.ProcessState.ExitCode()
	}
	// Nonzero child exits after explicit shutdown are not a failure to
	// release its OS handle; cmd.Wait has already reaped the process.
	return result
}

func (t *stdioTransport) stderrTail() string {
	return strings.TrimSpace(t.stderr.snapshot())
}
