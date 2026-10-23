//go:build windows

package shell

import (
	"errors"
	"os"
	"os/exec"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func configureCommandLifecycle(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.CreationFlags |= windows.CREATE_NEW_PROCESS_GROUP
	cmd.Cancel = func() error { return signalCommandTree(cmd, true) }
	cmd.WaitDelay = time.Second
}

func signalCommandTree(cmd *exec.Cmd, force bool) error {
	if cmd == nil || cmd.Process == nil || cmd.Process.Pid <= 0 {
		return os.ErrProcessDone
	}
	pid := uint32(cmd.Process.Pid)
	if !force && windows.GenerateConsoleCtrlEvent(windows.CTRL_BREAK_EVENT, pid) == nil {
		return nil
	}
	return terminateProcessTree(pid)
}

func processTreeTerminationOrder(root uint32, children map[uint32][]uint32) []uint32 {
	if root == 0 {
		return nil
	}
	type entry struct {
		pid      uint32
		expanded bool
	}
	stack := []entry{{pid: root}}
	seen := make(map[uint32]bool)
	var order []uint32
	for len(stack) != 0 {
		item := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if item.expanded {
			order = append(order, item.pid)
			continue
		}
		if item.pid == 0 || seen[item.pid] {
			continue
		}
		seen[item.pid] = true
		stack = append(stack, entry{pid: item.pid, expanded: true})
		for _, child := range children[item.pid] {
			if child != 0 && !seen[child] {
				stack = append(stack, entry{pid: child})
			}
		}
	}
	return order
}

func terminateProcessTree(root uint32) (result error) {
	if root == 0 {
		return os.ErrProcessDone
	}
	snapshotStarted := time.Now()
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return err
	}
	defer func() { result = errors.Join(result, windows.CloseHandle(snapshot)) }()
	children := map[uint32][]uint32{}
	entry := windows.ProcessEntry32{Size: uint32(unsafe.Sizeof(windows.ProcessEntry32{}))}
	if err := windows.Process32First(snapshot, &entry); err != nil {
		return err
	}
	for {
		children[entry.ParentProcessID] = append(children[entry.ParentProcessID], entry.ProcessID)
		entry.Size = uint32(unsafe.Sizeof(windows.ProcessEntry32{}))
		if err := windows.Process32Next(snapshot, &entry); err != nil {
			if errors.Is(err, windows.ERROR_NO_MORE_FILES) {
				break
			}
			return err
		}
	}
	// Toolhelp is a best-effort snapshot for non-worker commands. Protected
	// workers instead require a Job Object assigned before thread resume.
	for _, pid := range processTreeTerminationOrder(root, children) {
		handle, err := windows.OpenProcess(windows.PROCESS_TERMINATE|windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.SYNCHRONIZE, false, pid)
		if err != nil {
			if errors.Is(err, windows.ERROR_INVALID_PARAMETER) {
				continue
			}
			result = errors.Join(result, err)
			continue
		}
		var created, exited, kernel, user windows.Filetime
		if err := windows.GetProcessTimes(handle, &created, &exited, &kernel, &user); err != nil {
			result = errors.Join(result, err, windows.CloseHandle(handle))
			continue
		}
		if created.Nanoseconds() > snapshotStarted.UnixNano() {
			result = errors.Join(result, errors.New("Windows process PID was reused during tree termination"), windows.CloseHandle(handle))
			continue
		}
		state, waitErr := windows.WaitForSingleObject(handle, 0)
		if waitErr != nil {
			result = errors.Join(result, waitErr)
		} else if state != uint32(windows.WAIT_OBJECT_0) {
			result = errors.Join(result, windows.TerminateProcess(handle, 1))
		}
		result = errors.Join(result, windows.CloseHandle(handle))
	}
	return result
}
