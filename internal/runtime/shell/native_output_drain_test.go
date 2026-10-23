package shell

import (
	"errors"
	"io"
	"os"
	"sync"
	"testing"
	"time"
)

func TestIsolatedProcessOutputDrainDoesNotWaitForeverForInheritedPipe(t *testing.T) {
	stdout, stdoutWriter, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	stderr, stderrWriter, err := os.Pipe()
	if err != nil {
		_ = stdout.Close()
		_ = stdoutWriter.Close()
		t.Fatal(err)
	}
	defer stdoutWriter.Close()
	defer stderrWriter.Close()
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, _ = io.Copy(io.Discard, stdout)
	}()
	go func() {
		defer wg.Done()
		_, _ = io.Copy(io.Discard, stderr)
	}()
	started := time.Now()
	if err := waitIsolatedProcessOutput(&wg, stdout, stderr); !errors.Is(err, ErrNativeOutputTruncated) {
		t.Fatalf("inherited pipe writers did not produce incomplete-output status: %v", err)
	}
	if elapsed := time.Since(started); elapsed > 4*time.Second {
		t.Fatalf("output drain was unbounded: %v", elapsed)
	}
}
