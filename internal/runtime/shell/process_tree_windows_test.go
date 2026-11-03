//go:build windows

package shell

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestWindowsJobChild(t *testing.T) {
	if os.Getenv("CM_NATIVE_JOB_GRANDCHILD") == "1" {
		if err := os.WriteFile(os.Getenv("CM_NATIVE_JOB_READY"), []byte(strconv.Itoa(os.Getpid())), 0600); err != nil {
			t.Fatal(err)
		}
		time.Sleep(30 * time.Second)
		return
	}
	if os.Getenv("CM_NATIVE_JOB_CHILD") == "1" {
		if os.Getenv("CM_NATIVE_JOB_READY") != "" {
			child := exec.Command(windowsTestExecutable(t), "-test.run=^TestWindowsJobChild$")
			child.Env = append(os.Environ(), "CM_NATIVE_JOB_GRANDCHILD=1")
			if err := child.Start(); err != nil {
				t.Fatal(err)
			}
			_ = child.Process.Release()
		}
		time.Sleep(30 * time.Second)
	}
}

func windowsTestExecutable(t *testing.T) string {
	t.Helper()
	filename, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	return filename
}

func TestWindowsJobObjectCloseReapsActiveChild(t *testing.T) {
	ready := filepath.Join(t.TempDir(), "grandchild-pid")
	command := exec.Command(windowsTestExecutable(t), "-test.run=^TestWindowsJobChild$")
	command.Env = append(os.Environ(), "CM_NATIVE_JOB_CHILD=1", "CM_NATIVE_JOB_READY="+ready)
	command.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_SUSPENDED}
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = command.Process.Kill()
		if command.ProcessState == nil {
			_ = command.Wait()
		}
	}()
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if job != 0 {
			_ = windows.CloseHandle(job)
		}
	}()
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		t.Fatal(err)
	}
	handle, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(command.Process.Pid))
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(handle)
	if err := windows.AssignProcessToJobObject(job, handle); err != nil {
		t.Fatal(err)
	}
	if err := resumeSuspendedWindowsTestProcess(uint32(command.Process.Pid)); err != nil {
		t.Fatal(err)
	}
	var grandchildPID uint64
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		data, err := os.ReadFile(ready)
		if err == nil {
			grandchildPID, err = strconv.ParseUint(string(data), 10, 32)
			if err != nil {
				t.Fatal(err)
			}
			break
		}
		if !errors.Is(err, os.ErrNotExist) {
			t.Fatal(err)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if grandchildPID == 0 {
		t.Fatal("suspended Windows process never launched its job descendant")
	}
	grandchild, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(grandchildPID))
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(grandchild)
	if state, err := windows.WaitForSingleObject(grandchild, 0); err != nil || state != uint32(windows.WAIT_TIMEOUT) {
		t.Fatalf("job descendant exited before job close: state=%d error=%v", state, err)
	}
	if err := windows.CloseHandle(job); err != nil {
		t.Fatalf("active Windows job failed to close: %v", err)
	}
	job = 0
	if state, err := windows.WaitForSingleObject(grandchild, 5000); err != nil || state != uint32(windows.WAIT_OBJECT_0) {
		t.Fatalf("job close left a running grandchild: state=%d error=%v", state, err)
	}
	_ = command.Wait()
	if command.ProcessState == nil || !command.ProcessState.Exited() {
		t.Fatal("Windows job leader was not reaped after kill-on-close")
	}
}

func TestWindowsProcessTreeTerminationOrderRejectsCyclesAndDuplicateChildren(t *testing.T) {
	children := map[uint32][]uint32{
		1: {2, 3, 2, 0},
		2: {4, 1},
		3: {4, 5},
		5: {3},
	}
	order := processTreeTerminationOrder(1, children)
	if len(order) != 5 || order[len(order)-1] != 1 {
		t.Fatalf("invalid postorder: %v", order)
	}
	indices := map[uint32]int{}
	for i, pid := range order {
		if pid == 0 {
			t.Fatal("termination order contained the Windows system idle PID")
		}
		if _, exists := indices[pid]; exists {
			t.Fatalf("duplicate PID %d in termination order: %v", pid, order)
		}
		indices[pid] = i
	}
	for _, pid := range []uint32{2, 3, 4, 5} {
		if _, exists := indices[pid]; !exists {
			t.Fatalf("missing descendant %d: %v", pid, order)
		}
		if indices[pid] >= indices[1] {
			t.Fatalf("descendant %d terminated after its root: %v", pid, order)
		}
	}
	if order := processTreeTerminationOrder(0, children); len(order) != 0 {
		t.Fatalf("invalid root produced termination order: %v", order)
	}
	if err := terminateProcessTree(0); !errors.Is(err, os.ErrProcessDone) {
		t.Fatalf("invalid root was not rejected before snapshot: %v", err)
	}
}

func TestWindowsJobObjectCloseReleasesHandle(t *testing.T) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		_ = windows.CloseHandle(job)
		t.Fatal(err)
	}
	if err := windows.CloseHandle(job); err != nil {
		t.Fatalf("failed to release an empty job handle: %v", err)
	}
	if err := windows.TerminateJobObject(job, 1); !errors.Is(err, windows.ERROR_INVALID_HANDLE) {
		t.Fatalf("owned job handle remained live after close: %v", err)
	}
}

func resumeSuspendedWindowsTestProcess(pid uint32) (result error) {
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
				return errors.New("suspended test process has multiple threads before job admission")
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
		return errors.New("suspended test process thread is unavailable")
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
		return errors.New("test process was not in the expected suspended state")
	}
	return nil
}
