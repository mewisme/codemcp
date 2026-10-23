//go:build windows

package shell

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func validateOSNativeWorkerPrincipal(principal NativeWorkerPrincipal) error {
	if principal.Token == 0 || principal.UserID != 0 || principal.GroupID != 0 {
		return errors.New("native Windows worker requires a broker-owned process token")
	}
	worker, err := windows.Token(principal.Token).GetTokenUser()
	if err != nil {
		return err
	}
	var tokenType uint32
	var got uint32
	if err := windows.GetTokenInformation(windows.Token(principal.Token), windows.TokenType,
		(*byte)(unsafe.Pointer(&tokenType)), uint32(unsafe.Sizeof(tokenType)), &got); err != nil {
		return err
	}
	if got != uint32(unsafe.Sizeof(tokenType)) || tokenType != windows.TokenPrimary {
		return errors.New("native Windows worker requires a primary process token")
	}
	var elevated uint32
	if err := windows.GetTokenInformation(windows.Token(principal.Token), windows.TokenElevation,
		(*byte)(unsafe.Pointer(&elevated)), uint32(unsafe.Sizeof(elevated)), &got); err != nil {
		return err
	}
	if got != uint32(unsafe.Sizeof(elevated)) || elevated != 0 {
		return errors.New("native Windows worker token must not be elevated")
	}
	var uiAccess uint32
	if err := windows.GetTokenInformation(windows.Token(principal.Token), windows.TokenUIAccess,
		(*byte)(unsafe.Pointer(&uiAccess)), uint32(unsafe.Sizeof(uiAccess)), &got); err != nil {
		return err
	}
	if got != uint32(unsafe.Sizeof(uiAccess)) || uiAccess != 0 {
		return errors.New("native Windows worker token must not have UIAccess")
	}
	if err := validateNativeWorkerPrivileges(windows.Token(principal.Token)); err != nil {
		return err
	}
	current, err := windows.OpenCurrentProcessToken()
	if err != nil {
		return err
	}
	defer current.Close()
	operator, err := current.GetTokenUser()
	if err != nil {
		return err
	}
	if worker.User.Sid.Equals(operator.User.Sid) {
		return errors.New("native Windows worker token uses the operator SID")
	}
	return nil
}

func validateNativeWorkerPrivileges(token windows.Token) error {
	name, err := windows.UTF16PtrFromString("SeChangeNotifyPrivilege")
	if err != nil {
		return err
	}
	var allowed windows.LUID
	if err := windows.LookupPrivilegeValue(nil, name, &allowed); err != nil {
		return err
	}
	var needed uint32
	err = windows.GetTokenInformation(token, windows.TokenPrivileges, nil, 0, &needed)
	if !errors.Is(err, windows.ERROR_INSUFFICIENT_BUFFER) || needed == 0 || needed > 64*1024 {
		return errors.New("native Windows worker token privileges cannot be verified")
	}
	buf := make([]byte, needed)
	var got uint32
	if err := windows.GetTokenInformation(token, windows.TokenPrivileges, &buf[0], needed, &got); err != nil {
		return err
	}
	header := unsafe.Offsetof(windows.Tokenprivileges{}.Privileges)
	if uintptr(got) < header || got > needed {
		return errors.New("native Windows worker token privileges are malformed")
	}
	info := (*windows.Tokenprivileges)(unsafe.Pointer(&buf[0]))
	if uintptr(info.PrivilegeCount) > (uintptr(got)-header)/unsafe.Sizeof(windows.LUIDAndAttributes{}) {
		return errors.New("native Windows worker token privilege count is invalid")
	}
	if info.PrivilegeCount == 0 {
		return nil
	}
	return validateNativeWorkerPrivilegeAllowlist(info.AllPrivileges(), allowed)
}

func validateNativeWorkerPrivilegeAllowlist(privileges []windows.LUIDAndAttributes, allowed windows.LUID) error {
	for _, privilege := range privileges {
		if privilege.Luid != allowed {
			return errors.New("native Windows worker token retains a privilege outside its allowlist")
		}
	}
	return nil
}

func validateOSNativeWorkerResources(_ context.Context, request AgentProcessRequest, principal NativeWorkerPrincipal, _ NativeWorkerReadiness) error {
	worker, err := windows.Token(principal.Token).GetTokenUser()
	if err != nil {
		return err
	}
	privatePaths := []string{
		request.AgentRoot,
		filepath.Join(request.AgentRoot, "home"),
		filepath.Join(request.AgentRoot, "home", ".cm"),
		filepath.Join(request.AgentRoot, "home", ".config"),
		filepath.Join(request.AgentRoot, "home", ".local"),
		filepath.Join(request.AgentRoot, "home", ".local", "share"),
		filepath.Join(request.AgentRoot, "home", ".local", "state"),
		filepath.Join(request.AgentRoot, "home", ".cache"),
		filepath.Join(request.AgentRoot, "home", "AppData"),
		filepath.Join(request.AgentRoot, "home", "AppData", "Roaming"),
		filepath.Join(request.AgentRoot, "home", "AppData", "Local"),
		filepath.Join(request.AgentRoot, "run"),
		filepath.Join(request.AgentRoot, "tmp"),
	}
	for _, path := range append([]string{request.WorkspaceRoot, request.CWD}, privatePaths...) {
		info, err := os.Lstat(path)
		if err != nil {
			return err
		}
		if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return errors.New("native Windows worker directory is missing or unsafe")
		}
		name, err := windows.UTF16PtrFromString(path)
		if err != nil {
			return err
		}
		attributes, err := windows.GetFileAttributes(name)
		if err != nil || attributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return errors.New("native Windows worker directory contains an untrusted reparse point")
		}
	}
	for _, path := range privatePaths {
		sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT,
			windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
		if err != nil || sd == nil {
			return errors.New("native Windows worker private directory ACL is unavailable")
		}
		owner, _, err := sd.Owner()
		if err != nil || owner == nil || !owner.Equals(worker.User.Sid) {
			return errors.New("native Windows worker private directory has an incorrect owner")
		}
		dacl, _, err := sd.DACL()
		if err != nil || dacl == nil {
			return errors.New("native Windows worker private directory has no enforced DACL")
		}
		control, _, err := sd.Control()
		if err != nil || control&windows.SE_DACL_PROTECTED == 0 {
			return errors.New("native Windows worker private directory inherits untrusted ACL entries")
		}
		if err := validateNativeWorkerPrivateACL(dacl, worker.User.Sid); err != nil {
			return err
		}
	}
	return nil
}

func validateNativeWorkerPrivateACL(dacl *windows.ACL, worker *windows.SID) error {
	if dacl == nil || worker == nil || dacl.AceCount == 0 {
		return errors.New("native Windows worker private directory ACL is missing")
	}
	system, err := windows.StringToSid("S-1-5-18")
	if err != nil {
		return err
	}
	workerAllowed := false
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil || ace == nil {
			return errors.New("native Windows worker directory has an unreadable ACE")
		}
		if ace.Header.AceType == windows.ACCESS_DENIED_ACE_TYPE {
			return errors.New("native Windows worker directory has an explicit denial which cannot be safely verified")
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE ||
			ace.Header.AceSize < uint16(unsafe.Offsetof(windows.ACCESS_ALLOWED_ACE{}.SidStart)+8) {
			return errors.New("native Windows worker directory has an unsupported ACL entry")
		}
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		if !sid.Equals(worker) && !sid.Equals(system) {
			return errors.New("native Windows worker directory grants access to an unrelated identity")
		}
		if sid.Equals(worker) {
			// FILE_ALL_ACCESS is not exported by x/sys/windows. The Win32
			// directory full-control mask is STANDARD_RIGHTS_REQUIRED |
			// SYNCHRONIZE | 0x1ff (all file/directory-specific rights).
			const fileAllAccess windows.ACCESS_MASK = windows.STANDARD_RIGHTS_REQUIRED | windows.SYNCHRONIZE | 0x1ff
			if ace.Mask&windows.GENERIC_ALL == 0 && ace.Mask&fileAllAccess != fileAllAccess {
				return errors.New("native Windows worker directory does not grant full private state access")
			}
			workerAllowed = true
		}
	}
	if !workerAllowed {
		return errors.New("native Windows worker directory ACL does not grant worker access")
	}
	return nil
}

func prepareOSNativeWorkerCommand(command *exec.Cmd, principal NativeWorkerPrincipal) error {
	if command == nil {
		return ErrNativeAgentLauncherUnavailable
	}
	if command.SysProcAttr == nil {
		command.SysProcAttr = &syscall.SysProcAttr{}
	}
	if command.SysProcAttr.Token != 0 {
		return errors.New("native command already has a Windows process token")
	}
	if err := validateNativeWindowsWorkerLaunchAttributes(command.SysProcAttr); err != nil {
		return err
	}
	var token windows.Token
	access := uint32(windows.TOKEN_ASSIGN_PRIMARY | windows.TOKEN_DUPLICATE | windows.TOKEN_QUERY | windows.TOKEN_ADJUST_DEFAULT | windows.TOKEN_ADJUST_SESSIONID)
	if err := windows.DuplicateTokenEx(windows.Token(principal.Token), access, nil, windows.SecurityImpersonation, windows.TokenPrimary, &token); err != nil {
		return fmt.Errorf("duplicate protected Windows worker token: %w", err)
	}
	command.SysProcAttr.Token = syscall.Token(token)
	return nil
}

func validateNativeWindowsWorkerLaunchAttributes(attributes *syscall.SysProcAttr) error {
	if attributes == nil || attributes.CreationFlags & ^uint32(windows.CREATE_NEW_PROCESS_GROUP|windows.CREATE_SUSPENDED) != 0 ||
		attributes.ParentProcess != 0 || len(attributes.AdditionalInheritedHandles) != 0 {
		return errors.New("native Windows worker forbids unsafe creation flags, spoofed parents and inherited handles")
	}
	return nil
}

type nativeWorkerProcess struct {
	mu              sync.Mutex
	cmd             *exec.Cmd
	job             windows.Handle
	token           windows.Token
	cancelRequested atomic.Bool
	cancelQueued    atomic.Bool
	assigned        bool
	closed          bool
}

func newNativeWorkerProcess(command *exec.Cmd) AgentProcessIsolation {
	process := &nativeWorkerProcess{cmd: command}
	if command != nil && command.SysProcAttr != nil {
		process.token = windows.Token(command.SysProcAttr.Token)
	}
	return process
}

func (process *nativeWorkerProcess) closeWorkerToken() error {
	if process.token == 0 {
		return nil
	}
	token := process.token
	process.token = 0
	if process.cmd != nil && process.cmd.SysProcAttr != nil {
		process.cmd.SysProcAttr.Token = 0
	}
	return token.Close()
}

func (process *nativeWorkerProcess) cancelWorker() error {
	process.cancelRequested.Store(true)
	if process.cancelQueued.CompareAndSwap(false, true) {
		go func() { _ = process.Terminate(true) }()
	}
	return nil
}

type nativeWorkerJobAccounting struct {
	totalUserTime             int64
	totalKernelTime           int64
	thisPeriodTotalUserTime   int64
	thisPeriodTotalKernelTime int64
	totalPageFaultCount       uint32
	totalProcesses            uint32
	activeProcesses           uint32
	totalTerminatedProcesses  uint32
}

func closeNativeWorkerJob(job windows.Handle, assigned bool) error {
	if job == 0 {
		return nil
	}
	var err error
	if assigned {
		var accounting nativeWorkerJobAccounting
		queryErr := windows.QueryInformationJobObject(job, windows.JobObjectBasicAccountingInformation,
			uintptr(unsafe.Pointer(&accounting)), uint32(unsafe.Sizeof(accounting)), nil)
		if queryErr != nil || accounting.activeProcesses != 0 {
			err = errors.Join(queryErr, windows.TerminateJobObject(job, 1))
		}
		if err == nil {
			deadline := time.Now().Add(3 * time.Second)
			for {
				var accounting nativeWorkerJobAccounting
				queryErr := windows.QueryInformationJobObject(job, windows.JobObjectBasicAccountingInformation,
					uintptr(unsafe.Pointer(&accounting)), uint32(unsafe.Sizeof(accounting)), nil)
				if queryErr != nil {
					err = queryErr
					break
				}
				if accounting.activeProcesses == 0 {
					break
				}
				if !time.Now().Before(deadline) {
					err = errors.New("native Windows worker Job Object still has active processes after termination")
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
		}
	}
	return errors.Join(err, windows.CloseHandle(job))
}

func (process *nativeWorkerProcess) Start() (launchErr error) {
	if process == nil || process.cmd == nil {
		return ErrNativeAgentLauncherUnavailable
	}
	process.mu.Lock()
	defer process.mu.Unlock()
	if process.closed || process.job != 0 || process.cmd.Process != nil {
		return ErrNativeAgentLauncherUnavailable
	}
	if process.token == 0 || process.cmd.SysProcAttr == nil || windows.Token(process.cmd.SysProcAttr.Token) != process.token {
		return errors.Join(ErrNativeAgentLauncherUnavailable, errors.New("native Windows worker requires its protected primary token"), process.closeWorkerToken())
	}
	if err := validateNativeWindowsWorkerLaunchAttributes(process.cmd.SysProcAttr); err != nil {
		return errors.Join(ErrNativeAgentLauncherUnavailable, errors.New("native Windows worker launch attributes are unsafe"), process.closeWorkerToken())
	}
	if err := validateOSNativeWorkerPrincipal(NativeWorkerPrincipal{Token: uintptr(process.token)}); err != nil {
		return errors.Join(ErrNativeAgentLauncherUnavailable, err, process.closeWorkerToken())
	}
	defer func() { launchErr = errors.Join(launchErr, process.closeWorkerToken()) }()
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return err
	}
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		return errors.Join(err, windows.CloseHandle(job))
	}
	process.job = job
	process.cmd.Cancel = process.cancelWorker
	process.cmd.SysProcAttr.CreationFlags |= windows.CREATE_SUSPENDED
	if err := process.cmd.Start(); err != nil {
		process.job = 0
		return errors.Join(err, windows.CloseHandle(job))
	}
	cleanupLaunch := func(cause error) error {
		killErr := process.cmd.Process.Kill()
		jobErr := closeNativeWorkerJob(job, process.assigned)
		_ = process.cmd.Wait()
		process.job = 0
		process.assigned = false
		if errors.Is(killErr, os.ErrProcessDone) {
			killErr = nil
		}
		return errors.Join(cause, killErr, jobErr)
	}
	if process.cancelRequested.Load() {
		return cleanupLaunch(context.Canceled)
	}
	handle, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(process.cmd.Process.Pid))
	if err != nil {
		return cleanupLaunch(err)
	}
	defer func() { launchErr = errors.Join(launchErr, windows.CloseHandle(handle)) }()
	if err := windows.AssignProcessToJobObject(job, handle); err != nil {
		return cleanupLaunch(err)
	}
	process.assigned = true
	if process.cancelRequested.Load() {
		return cleanupLaunch(context.Canceled)
	}
	if err := resumeNativeWorkerProcess(uint32(process.cmd.Process.Pid)); err != nil {
		return cleanupLaunch(err)
	}
	if process.cancelRequested.Load() {
		return cleanupLaunch(context.Canceled)
	}
	return nil
}

func resumeNativeWorkerProcess(pid uint32) (result error) {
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
				return errors.New("native Windows worker has multiple threads before job admission")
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
		return errors.New("native Windows worker primary thread is unavailable")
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
		return errors.New("native Windows worker was not in the expected suspended state")
	}
	return nil
}

func (process *nativeWorkerProcess) Terminate(force bool) error {
	if process == nil || process.cmd == nil {
		return os.ErrProcessDone
	}
	process.mu.Lock()
	defer process.mu.Unlock()
	if process.closed {
		return os.ErrProcessDone
	}
	if process.assigned && process.job != 0 {
		if !force && process.cmd.Process != nil {
			if windows.GenerateConsoleCtrlEvent(windows.CTRL_BREAK_EVENT, uint32(process.cmd.Process.Pid)) == nil {
				return nil
			}
		}
		if err := windows.TerminateJobObject(process.job, 1); err != nil {
			return err
		}
		return nil
	}
	if process.cmd.Process == nil {
		return os.ErrProcessDone
	}
	return process.cmd.Process.Kill()
}

func (process *nativeWorkerProcess) Close() error {
	if process == nil {
		return nil
	}
	process.mu.Lock()
	defer process.mu.Unlock()
	process.closed = true
	closeErr := process.closeWorkerToken()
	if process.job == 0 {
		return closeErr
	}
	job := process.job
	process.job = 0
	assigned := process.assigned
	process.assigned = false
	return errors.Join(closeErr, closeNativeWorkerJob(job, assigned))
}
