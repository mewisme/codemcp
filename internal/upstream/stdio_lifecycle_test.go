package upstream

import (
	"bytes"
	"context"
	"errors"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

func requirePOSIXStdio(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("test fixture requires POSIX shell; Windows cross-compile is validated separately")
	}
}

func waitProcessReaped(t *testing.T, transport *stdioTransport) {
	t.Helper()
	select {
	case <-transport.processDone:
	case <-time.After(4 * time.Second):
		t.Fatal("upstream child process was not reaped after cancellation")
	}
	select {
	case <-transport.closeDone:
	case <-time.After(4 * time.Second):
		t.Fatal("upstream close owner did not finish")
	}
}

func TestStdioStderrRetentionIsBoundedAndSafeForConcurrentReaders(t *testing.T) {
	var stderr boundedStderr
	const writes = 40
	var wg sync.WaitGroup
	for i := 0; i < writes; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 20; j++ {
				if _, err := stderr.Write(bytes.Repeat([]byte{'e'}, 4096)); err != nil {
					t.Error(err)
				}
				_ = stderr.snapshot()
			}
		}()
	}
	wg.Wait()
	if len(stderr.data) > maxStdioStderrBytes || !stderr.truncated {
		t.Fatalf("noisy stderr retention exceeded budget: size=%d truncated=%t", len(stderr.data), stderr.truncated)
	}
	if tail := stderr.snapshot(); !strings.HasPrefix(tail, "[upstream stderr truncated") ||
		len(tail) > maxStdioStderrBytes+128 {
		t.Fatalf("bounded stderr exposure invalid: size=%d", len(tail))
	}
}

func TestStdioCancellationDuringBlockedReadReapsChildAndReader(t *testing.T) {
	requirePOSIXStdio(t)
	transport, err := startStdio(context.Background(), Server{
		ID: "blocked-read", Transport: "stdio", Command: "sh",
		Args: []string{"-c", "trap '' INT; exec sleep 30"},
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err = transport.roundTrip(ctx, []byte(`{"jsonrpc":"2.0","id":12,"method":"test"}`), 12)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("blocked stdout did not honor caller deadline: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("stdio cancellation waited too long: %v", elapsed)
	}
	waitProcessReaped(t, transport)
	if err := transport.close(context.Background()); err != nil {
		t.Fatalf("repeat close failed after forced teardown: %v", err)
	}
	if _, err := transport.roundTrip(context.Background(), []byte("{}"), 2); err == nil {
		t.Fatal("closed stdio connection accepted a new request")
	}
}

func TestStdioCancellationWhileWritingIntoUnreadPipeReapsChild(t *testing.T) {
	requirePOSIXStdio(t)
	transport, err := startStdio(context.Background(), Server{
		ID: "blocked-write", Transport: "stdio", Command: "sh",
		Args: []string{"-c", "trap '' INT; exec sleep 30"},
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 140*time.Millisecond)
	defer cancel()
	large := bytes.Repeat([]byte("x"), 2<<20)
	start := time.Now()
	_, err = transport.roundTrip(ctx, large, 25)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("unread stdin write failed to honor context: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("blocked stdin wrote past deadline: %v", elapsed)
	}
	waitProcessReaped(t, transport)
}

func TestStdioPersistentReaderSkipsUnrelatedFramesThenReceivesMatchingReply(t *testing.T) {
	requirePOSIXStdio(t)
	transport, err := startStdio(context.Background(), Server{
		ID: "protocol-frames", Transport: "stdio", Command: "sh",
		Args: []string{"-c", `while IFS= read -r line; do
printf '%s\n' '{"jsonrpc":"2.0","method":"notifications/progress"}'
printf '%s\n' '{"jsonrpc":"2.0","id":900,"result":{"wrong":true}}'
printf '%s\n' '{"jsonrpc":"2.0","id":37,"result":{"ok":true}}'
done`},
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	response, err := transport.roundTrip(ctx, []byte(`{"jsonrpc":"2.0","id":37,"method":"test"}`), 37)
	if err != nil || !bytes.Contains(response.Result, []byte(`"ok":true`)) {
		t.Fatalf("persistent stdout pump dropped matching response: %#v %v", response, err)
	}
	if err := transport.close(context.Background()); err != nil {
		t.Fatal(err)
	}
	waitProcessReaped(t, transport)
}

func TestStdioClosedAfterNonzeroChildExitIsNotCleanupFailure(t *testing.T) {
	requirePOSIXStdio(t)
	transport, err := startStdio(context.Background(), Server{
		ID: "nonzero-exit", Transport: "stdio", Command: "sh",
		Args: []string{"-c", "exit 17"},
	})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-transport.processDone:
	case <-time.After(time.Second):
		t.Fatal("child process did not terminate")
	}
	for i := 0; i < 2; i++ {
		if err := transport.close(context.Background()); err != nil {
			t.Fatalf("reaped nonzero child close attempt %d: %v", i, err)
		}
	}
	if code := transport.cmd.ProcessState.ExitCode(); code != 17 {
		t.Fatalf("recorded exit code %d, want 17", code)
	}
}

func TestStdioConcurrentCloseUsesExactlyOneProcessReaper(t *testing.T) {
	requirePOSIXStdio(t)
	transport, err := startStdio(context.Background(), Server{
		ID: "close-once", Transport: "stdio", Command: "sh",
		Args: []string{"-c", "trap '' INT; exec sleep 30"},
	})
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	results := make(chan error, 6)
	for i := 0; i < cap(results); i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			results <- transport.close(ctx)
		}()
	}
	wg.Wait()
	close(results)
	for err := range results {
		if err != nil {
			t.Fatalf("concurrent close returned inconsistent result: %v", err)
		}
	}
	waitProcessReaped(t, transport)
}

func TestStdioCancellationDuringNotifyUnblocksBlockedWrite(t *testing.T) {
	requirePOSIXStdio(t)
	transport, err := startStdio(context.Background(), Server{
		ID: "notify-blocked", Transport: "stdio", Command: "sh",
		Args: []string{"-c", "trap '' INT; exec sleep 30"},
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 140*time.Millisecond)
	defer cancel()
	err = transport.notify(ctx, bytes.Repeat([]byte("n"), 2<<20))
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("stdio notify ignored cancellation: %v", err)
	}
	waitProcessReaped(t, transport)
}
