//go:build windows

package shell

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

type windowsHostProcess struct {
	mu              sync.Mutex
	cmd             *exec.Cmd
	job             windows.Handle
	started         bool
	closed          bool
	cancelRequested atomic.Bool
	cancelQueued    atomic.Bool
}

func newHostProcessLifecycle(cmd *exec.Cmd) (AgentProcessIsolation, error) {
	if cmd == nil || cmd.Process != nil {
		return nil, errors.New("invalid trusted Windows host process")
	}
	return &windowsHostProcess{cmd: cmd}, nil
}

func (process *windowsHostProcess) cancel() error {
	process.cancelRequested.Store(true)
	if process.cancelQueued.CompareAndSwap(false, true) {
		go func() { _ = process.Terminate(true) }()
	}
	return nil
}

func (process *windowsHostProcess) Start() error {
	process.mu.Lock()
	defer process.mu.Unlock()
	if process.closed || process.started || process.cmd == nil || process.cmd.Process != nil {
		return errors.New("trusted Windows process lifecycle cannot be reused")
	}
	cmd := process.cmd
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	if cmd.SysProcAttr.CreationFlags & ^uint32(windows.CREATE_NEW_PROCESS_GROUP|windows.CREATE_SUSPENDED) != 0 ||
		cmd.SysProcAttr.Token != 0 || cmd.SysProcAttr.ParentProcess != 0 || len(cmd.SysProcAttr.AdditionalInheritedHandles) != 0 {
		return errors.New("trusted Windows process has unsupported launch attributes")
	}
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return fmt.Errorf("create trusted Windows Job Object: %w", err)
	}
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		return errors.Join(err, windows.CloseHandle(job))
	}
	process.job = job
	cmd.SysProcAttr.CreationFlags |= windows.CREATE_NEW_PROCESS_GROUP | windows.CREATE_SUSPENDED
	cmd.Cancel = process.cancel
	startedAt := time.Now()
	if err := cmd.Start(); err != nil {
		return errors.Join(err, process.closeJobLocked())
	}
	process.started = true
	abort := func(reason error) error {
		killErr := cmd.Process.Kill()
		if errors.Is(killErr, os.ErrProcessDone) {
			killErr = nil
		}
		waitErr := cmd.Wait()
		if _, exited := agentProcessExitCode(waitErr); exited {
			waitErr = nil
		}
		return errors.Join(reason, killErr, waitErr, process.closeJobLocked())
	}
	if process.cancelRequested.Load() {
		return abort(context.Canceled)
	}
	pid := uint32(cmd.Process.Pid)
	handle, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE|windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.SYNCHRONIZE, false, pid)
	if err != nil {
		return abort(err)
	}
	var created, exited, kernel, user windows.Filetime
	err = windows.GetProcessTimes(handle, &created, &exited, &kernel, &user)
	if err == nil && (created.Nanoseconds() < startedAt.Add(-time.Second).UnixNano() || created.Nanoseconds() > time.Now().Add(time.Second).UnixNano()) {
		err = errors.New("trusted Windows process identity changed before job admission")
	}
	if err == nil {
		err = windows.AssignProcessToJobObject(job, handle)
		if err == nil {
			err = resumeSuspendedWindowsProcess(pid)
		}
	}
	err = errors.Join(err, windows.CloseHandle(handle))
	if err != nil {
		return abort(err)
	}
	if process.cancelRequested.Load() {
		return abort(context.Canceled)
	}
	return nil
}

func resumeSuspendedWindowsProcess(pid uint32) (result error) {
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPTHREAD, 0)
	if err != nil {
		return err
	}
	defer func() { result = errors.Join(result, windows.CloseHandle(snapshot)) }()
	entry := windows.ThreadEntry32{Size: uint32(unsafe.Sizeof(windows.ThreadEntry32{}))}
	if err := windows.Thread32First(snapshot, &entry); err != nil {
		return err
	}
	var threadID uint32
	for {
		if entry.OwnerProcessID == pid {
			if threadID != 0 {
				return errors.New("trusted Windows process has multiple threads before job admission")
			}
			threadID = entry.ThreadID
		}
		entry.Size = uint32(unsafe.Sizeof(windows.ThreadEntry32{}))
		if err := windows.Thread32Next(snapshot, &entry); err != nil {
			if errors.Is(err, windows.ERROR_NO_MORE_FILES) {
				break
			}
			return err
		}
	}
	if threadID == 0 {
		return errors.New("suspended Windows process thread is unavailable")
	}
	thread, err := windows.OpenThread(windows.THREAD_SUSPEND_RESUME, false, threadID)
	if err != nil {
		return err
	}
	defer func() { result = errors.Join(result, windows.CloseHandle(thread)) }()
	previous, err := windows.ResumeThread(thread)
	if err != nil {
		return err
	}
	if previous != 1 {
		return errors.New("trusted Windows process was not in the expected suspended state")
	}
	return nil
}

func (process *windowsHostProcess) Terminate(force bool) error {
	if process == nil {
		return os.ErrProcessDone
	}
	process.mu.Lock()
	defer process.mu.Unlock()
	if process.closed || !process.started || process.job == 0 {
		return os.ErrProcessDone
	}
	if !force && process.cmd.Process != nil {
		if windows.GenerateConsoleCtrlEvent(windows.CTRL_BREAK_EVENT, uint32(process.cmd.Process.Pid)) == nil {
			return nil
		}
	}
	return windows.TerminateJobObject(process.job, 1)
}

type windowsJobAccounting struct {
	totalUserTime             int64
	totalKernelTime           int64
	thisPeriodTotalUserTime   int64
	thisPeriodTotalKernelTime int64
	totalPageFaultCount       uint32
	totalProcesses            uint32
	activeProcesses           uint32
	totalTerminatedProcesses  uint32
}

func (process *windowsHostProcess) closeJobLocked() error {
	job := process.job
	process.job = 0
	if job == 0 {
		return nil
	}
	var result error
	if process.started {
		var accounting windowsJobAccounting
		query := func() error {
			return windows.QueryInformationJobObject(job, windows.JobObjectBasicAccountingInformation, uintptr(unsafe.Pointer(&accounting)), uint32(unsafe.Sizeof(accounting)), nil)
		}
		if err := query(); err != nil {
			result = errors.Join(result, err)
		} else if accounting.activeProcesses != 0 {
			result = errors.Join(result, windows.TerminateJobObject(job, 1))
			deadline := time.Now().Add(3 * time.Second)
			for {
				if err := query(); err != nil {
					result = errors.Join(result, err)
					break
				}
				if accounting.activeProcesses == 0 {
					break
				}
				if !time.Now().Before(deadline) {
					result = errors.Join(result, errors.New("trusted Windows Job Object still contains live processes"))
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
		}
	}
	return errors.Join(result, windows.CloseHandle(job))
}

func (process *windowsHostProcess) Close() error {
	if process == nil {
		return nil
	}
	process.mu.Lock()
	defer process.mu.Unlock()
	if process.closed {
		return nil
	}
	process.closed = true
	return process.closeJobLocked()
}

var _ AgentProcessIsolation = (*windowsHostProcess)(nil)
