package shell

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sync"
)

// AgentProcessWaiter owns completion when the worker is not a child of the controller.
// Wait returns only after the process tree's cleanup outcome is known.
// Graceful termination must permit concurrent forced cancellation and close.
type AgentProcessWaiter interface {
	AgentProcessIsolation
	Wait() (int, error)
}

type agentProcessExitError struct{ code int }

func (err *agentProcessExitError) Error() string {
	return fmt.Sprintf("worker exited with status %d", err.code)
}
func (err *agentProcessExitError) ExitCode() int { return err.code }

func agentProcessExitCode(err error) (int, bool) {
	if err == nil {
		return 0, true
	}
	var exited interface{ ExitCode() int }
	if errors.As(err, &exited) {
		return exited.ExitCode(), true
	}
	return -1, false
}

func waitAgentProcess(cmd *exec.Cmd, isolation AgentProcessIsolation) error {
	if waiter, ok := isolation.(AgentProcessWaiter); ok {
		code, err := waiter.Wait()
		if err != nil {
			return err
		}
		if code < -1 || code > 255 {
			return errors.New("worker returned an invalid exit status")
		}
		if code != 0 {
			return &agentProcessExitError{code: code}
		}
		return nil
	}
	return cmd.Wait()
}

func agentProcessPID(cmd *exec.Cmd) int {
	if cmd != nil && cmd.Process != nil {
		return cmd.Process.Pid
	}
	return 0
}

func hasAgentProcessHandle(cmd *exec.Cmd, isolation AgentProcessIsolation) bool {
	_, remote := isolation.(AgentProcessWaiter)
	return remote || cmd != nil && cmd.Process != nil
}

func runIsolatedForegroundCommand(cmd *exec.Cmd, process AgentProcessWaiter) (error, bool, error) {
	stdoutWriter, stderrWriter := cmd.Stdout, cmd.Stderr
	if stdoutWriter == nil {
		stdoutWriter = io.Discard
	}
	if stderrWriter == nil {
		stderrWriter = io.Discard
	}
	stdout, stderr, closeWriters, err := openProcessPipes(cmd, true)
	if err != nil {
		return err, false, process.Close()
	}
	if err := process.Start(); err != nil {
		stopErr := process.Terminate(true)
		if errors.Is(stopErr, os.ErrProcessDone) {
			stopErr = nil
		}
		closeWriters()
		_ = stdout.Close()
		_ = stderr.Close()
		return err, false, errors.Join(stopErr, process.Close())
	}
	closeWriters()
	var output sync.WaitGroup
	output.Add(2)
	go func() { defer output.Done(); _, _ = io.Copy(stdoutWriter, stdout) }()
	go func() { defer output.Done(); _, _ = io.Copy(stderrWriter, stderr) }()
	result := waitAgentProcess(cmd, process)
	stopErr := process.Terminate(true)
	if errors.Is(stopErr, os.ErrProcessDone) {
		stopErr = nil
	}
	outputErr := waitIsolatedProcessOutput(&output, stdout, stderr)
	cleanupErr := errors.Join(stopErr, process.Close())
	if _, certain := agentProcessExitCode(result); !certain {
		cleanupErr = errors.Join(cleanupErr, result)
	}
	if errors.Is(outputErr, ErrNativeOutputReaderStuck) {
		cleanupErr = errors.Join(cleanupErr, outputErr)
	}
	return result, outputErr != nil, cleanupErr
}
