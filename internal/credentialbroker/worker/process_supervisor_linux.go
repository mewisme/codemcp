//go:build linux

package worker

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

type ProcessStreams struct {
	Stdin  *os.File
	Stdout *os.File
	Stderr *os.File
}

type LinuxProcessSupervisor struct {
	authority *LinuxPrivilegedAuthority
	grants    *HMACGrantAuthority
	config    LinuxProcessSupervisorConfig
	configID  string
	directory int
	root      int
	dirFile   FileIdentity
	rootFile  FileIdentity
	lock      *os.File
	mu        sync.Mutex
	live      map[string]*LinuxWorkerProcess
	closing   bool
	closed    bool
}

type LinuxWorkerProcess struct {
	supervisor *LinuxProcessSupervisor
	command    *exec.Cmd
	group      *linuxProcessGroup
	record     processRecord
	done       chan struct{}
	mu         sync.Mutex
	exitCode   int
	err        error
	finished   bool
}

func NewLinuxProcessSupervisor(ctx context.Context, authority *LinuxPrivilegedAuthority, grants *HMACGrantAuthority, cfg LinuxProcessSupervisorConfig) (*LinuxProcessSupervisor, error) {
	cfg = cfg.Clone()
	if ctx == nil || ctx.Err() != nil || authority == nil || authority.config.LeaseDir == "" || grants == nil || verifyProcessLaunchRuntime() != nil ||
		grants.brokerUID != authority.config.BrokerUID || grants.controllerUID != authority.config.ControllerUID ||
		cfg.Validate() != nil {
		return nil, ErrUnprovisioned
	}
	nonces, ok := grants.nonces.(*RootHelperNonceStore)
	if !ok || nonces == nil {
		return nil, ErrUnprovisioned
	}
	paths := append([]string{authority.config.LeaseDir, authority.config.StagingParent, nonces.directory, cfg.CgroupRoot,
		LinuxHelperPolicyPath, filepath.Dir(LinuxHelperPolicyPath)}, authority.config.OperatorConfigRoots...)
	for _, path := range paths {
		if pathsOverlap(cfg.StateDirectory, path) {
			return nil, ErrUnsafePath
		}
		if path != cfg.CgroupRoot {
			for _, root := range cfg.WorkspaceRoots {
				if pathsOverlap(root, path) {
					return nil, ErrUnsafePath
				}
			}
		}
	}
	state := &RootHelperNonceStore{directory: cfg.StateDirectory}
	dir, err := state.open()
	if err != nil {
		return nil, err
	}
	lock, err := lockHelperListenerAt(dir, "process-supervisor")
	if err != nil {
		unix.Close(dir)
		return nil, err
	}
	root, err := openProcessCgroupRoot(cfg.CgroupRoot)
	if err != nil {
		lock.Close()
		unix.Close(dir)
		return nil, err
	}
	var st unix.Stat_t
	if unix.Fstat(dir, &st) != nil {
		lock.Close()
		unix.Close(dir)
		unix.Close(root)
		return nil, ErrIdentity
	}
	rootFile, _ := processCgroupIdentity(root)
	s := &LinuxProcessSupervisor{authority: authority, grants: grants, config: cfg, configID: LinuxProcessSupervisorID(authority.config, cfg),
		directory: dir, root: root, dirFile: FileIdentity{Device: uint64(st.Dev), Inode: st.Ino}, rootFile: rootFile,
		lock: lock, live: make(map[string]*LinuxWorkerProcess)}
	if err := s.recover(ctx); err != nil {
		s.closeFiles()
		return nil, err
	}
	if !bindProcessSupervisor(authority, s) {
		s.closeFiles()
		return nil, ErrUnprovisioned
	}
	return s, nil
}

func LinuxProcessSupervisorID(cfg Config, process LinuxProcessSupervisorConfig) string {
	data, _ := json.Marshal(struct {
		Config  Config
		Process LinuxProcessSupervisorConfig
	}{cfg, process})
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func bindProcessSupervisor(authority *LinuxPrivilegedAuthority, next *LinuxProcessSupervisor) bool {
	previous := authority.processes.Load()
	if previous != nil {
		previous.mu.Lock()
		defer previous.mu.Unlock()
		if !previous.closed {
			return false
		}
	}
	return authority.processes.CompareAndSwap(previous, next)
}

func verifyProcessLaunchRuntime() error {
	if linuxHelperPrivileges() != nil || os.Getgid() != 0 || os.Getegid() != 0 {
		return ErrIdentity
	}
	groups, err := os.Getgroups()
	if err != nil {
		return ErrIdentity
	}
	for _, group := range groups {
		if group != 0 {
			return ErrIdentity
		}
	}
	nnp, err := unix.PrctlRetInt(unix.PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0)
	bits, bitsErr := unix.PrctlRetInt(unix.PR_GET_SECUREBITS, 0, 0, 0, 0)
	if err != nil || bitsErr != nil || nnp != 1 || bits != 0 {
		return ErrIdentity
	}
	header := unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}
	var caps [2]unix.CapUserData
	if unix.Capget(&header, &caps[0]) != nil || uint64(caps[0].Effective) != LinuxHelperCapabilityMask ||
		uint64(caps[0].Permitted) != LinuxHelperCapabilityMask || caps[0].Inheritable != 0 || caps[1] != (unix.CapUserData{}) {
		return ErrIdentity
	}
	for bit := 0; bit < 64; bit++ {
		value, err := unix.PrctlRetInt(unix.PR_CAPBSET_READ, uintptr(bit), 0, 0, 0)
		if errors.Is(err, unix.EINVAL) && bit > unix.CAP_SETFCAP {
			break
		}
		if err != nil || value != int((LinuxHelperCapabilityMask>>bit)&1) {
			return ErrIdentity
		}
	}
	return verifyProcessDescriptorFlags()
}

func (s *LinuxProcessSupervisor) verify() error {
	if s == nil || s.closed || s.lock == nil || s.authority == nil || s.grants == nil || verifyProcessLaunchRuntime() != nil {
		return ErrUnprovisioned
	}
	dir, err := (&RootHelperNonceStore{directory: s.config.StateDirectory}).open()
	if err != nil {
		return err
	}
	defer unix.Close(dir)
	var st unix.Stat_t
	if unix.Fstat(dir, &st) != nil || s.dirFile != (FileIdentity{Device: uint64(st.Dev), Inode: st.Ino}) {
		return ErrIdentity
	}
	root, err := openProcessCgroupRoot(s.config.CgroupRoot)
	if err != nil {
		return err
	}
	defer unix.Close(root)
	file, err := processCgroupIdentity(root)
	if err != nil || file != s.rootFile {
		return ErrIdentity
	}
	return nil
}

func (s *LinuxProcessSupervisor) records() (map[string]processRecord, error) {
	names, err := linuxDirectoryNames(s.directory)
	if err != nil {
		return nil, err
	}
	records := make(map[string]processRecord)
	for _, name := range names {
		if name == ".process-supervisor.lock" || strings.HasPrefix(name, ".process-") {
			continue
		}
		record, err := readProcessRecord(s.directory, name)
		if err != nil || record.validate(s.authority.config, s.configID, s.rootFile) != nil || name != record.ExecutionID+".json" {
			return nil, ErrLease
		}
		records[record.ExecutionID] = record
		if len(records) > 4096 {
			return nil, ErrLease
		}
	}
	return records, nil
}

func (s *LinuxProcessSupervisor) recover(ctx context.Context) error {
	if err := s.verify(); err != nil {
		return err
	}
	records, err := s.records()
	if err != nil {
		return err
	}
	if err := s.verifyRecordedGroups(records); err != nil {
		return err
	}
	for _, record := range records {
		if ctx == nil || ctx.Err() != nil {
			return ErrAccess
		}
		if err := s.finishRecord(ctx, record); err != nil {
			return err
		}
	}
	return nil
}

func (s *LinuxProcessSupervisor) verifyRecordedGroups(records map[string]processRecord) error {
	names, err := linuxDirectoryNames(s.root)
	if err != nil {
		return err
	}
	for _, name := range names {
		var st unix.Stat_t
		if unix.Fstatat(s.root, name, &st, unix.AT_SYMLINK_NOFOLLOW) != nil {
			return ErrIdentity
		}
		if st.Mode&unix.S_IFMT == unix.S_IFDIR {
			if !strings.HasPrefix(name, "worker-") {
				return ErrLease
			}
			if _, ok := records[strings.TrimPrefix(name, "worker-")]; !ok {
				return ErrLease
			}
		}
	}
	return nil
}

func (s *LinuxProcessSupervisor) finishRecord(ctx context.Context, record processRecord) error {
	name := processGroupName(record.ExecutionID)
	var linked unix.Stat_t
	err := unix.Fstatat(s.root, name, &linked, unix.AT_SYMLINK_NOFOLLOW)
	if errors.Is(err, unix.ENOENT) {
		next, err := record.finishAbsentGroup()
		if err != nil {
			return err
		}
		if next == record {
			return nil
		}
		return writeProcessRecord(s.directory, next, false)
	}
	if err != nil || record.State == "finished" {
		return ErrLease
	}
	group, err := openProcessGroup(s.root, name, record.Cgroup)
	if err != nil {
		return err
	}
	defer unix.Close(group.fd)
	if record.Cgroup == (FileIdentity{}) {
		// An interrupted mkdir may be adopted for cleanup only, never for execution.
		record.Cgroup = group.file
		if err := writeProcessRecord(s.directory, record, false); err != nil {
			return err
		}
	}
	stopCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := group.stop(stopCtx); err != nil {
		return err
	}
	record.State = "quiescent"
	if err := writeProcessRecord(s.directory, record, false); err != nil {
		return err
	}
	if err := group.remove(); err != nil {
		return err
	}
	record.State = "finished"
	return writeProcessRecord(s.directory, record, false)
}

func (s *LinuxProcessSupervisor) Launch(ctx context.Context, req LaunchRequest, streams ProcessStreams) (*LinuxWorkerProcess, error) {
	if s == nil || s.authority == nil || s.grants == nil || ctx == nil || ctx.Err() != nil {
		return nil, ErrGrant
	}
	req.Arguments = slices.Clone(req.Arguments)
	req.Environment = slices.Clone(req.Environment)
	if req.SupervisorID != s.configID || !slices.Contains(s.config.WorkspaceRoots, req.Lease.Request.WorkspaceRoot) {
		return nil, ErrGrant
	}
	scope, err := LaunchGrantScope(s.authority.config, req)
	if err != nil {
		return nil, err
	}
	if err := validateProcessStreams(streams); err != nil {
		return nil, err
	}
	if _, err := launchGrantForRequest(ctx, scope, req); err != nil {
		return nil, err
	}
	if err := s.grants.AuthorizeWorkerGrant(ctx, scope); err != nil {
		return nil, err
	}
	var process *LinuxWorkerProcess
	err = withLinuxOperationLease(ctx, s.authority.config, req.Lease, OperationLaunch, func() (launchErr error) {
		id, err := processLeaseSupervisor(ctx, s.authority.config, req.Lease)
		if err != nil || id != s.configID {
			return ErrLease
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.closing || s.verify() != nil {
			return ErrUnprovisioned
		}
		if _, err := s.authority.InspectWorkerAccess(ctx, req.Lease, s.authority.config.OperatorConfigRoots); err != nil {
			return err
		}
		records, err := s.records()
		if err != nil || s.verifyRecordedGroups(records) != nil {
			return ErrLease
		}
		if err := s.retireFinished(records); err != nil || len(records) >= 4096 {
			return ErrLease
		}
		if _, exists := records[req.ExecutionID]; exists {
			return ErrLease
		}
		record := processRecord{Version: 1, ConfigID: s.configID, ExecutionID: req.ExecutionID, CommandDigest: scope.CommandDigest,
			Lease: req.Lease, CgroupRoot: s.rootFile, State: "reserved", ExitCode: -1}
		if err := writeProcessRecord(s.directory, record, true); err != nil {
			return err
		}
		defer func() {
			if launchErr == nil || process != nil {
				return
			}
			current, readErr := readProcessRecord(s.directory, record.ExecutionID+".json")
			if readErr != nil {
				launchErr = errors.Join(launchErr, readErr)
				return
			}
			cleanup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			launchErr = errors.Join(launchErr, s.finishRecord(cleanup, current))
		}()
		if err := unix.Mkdirat(s.root, processGroupName(req.ExecutionID), 0755); err != nil {
			return ErrAccess
		}
		group, err := openProcessGroup(s.root, processGroupName(req.ExecutionID), FileIdentity{})
		if err != nil {
			return err
		}
		record.Cgroup = group.file
		if err := writeProcessRecord(s.directory, record, false); err != nil {
			unix.Close(group.fd)
			return err
		}
		if err := group.setLimits(s.config.MaxProcesses, s.config.MaxMemoryBytes); err != nil {
			unix.Close(group.fd)
			return err
		}
		executable, directory, script, err := pinWorkerProcessCommand(req)
		if err != nil {
			unix.Close(group.fd)
			return err
		}
		defer unix.Close(executable)
		defer unix.Close(directory)
		cmd := exec.Command("/proc/self/fd/" + strconv.Itoa(executable))
		if script != nil {
			defer script.Close()
			cmd.Path = "/proc/self/fd/3"
			cmd.ExtraFiles = []*os.File{script}
		}
		cmd.Args = append([]string(nil), req.Arguments...)
		cmd.Env = append([]string{}, req.Environment...)
		cmd.Dir = "/proc/self/fd/" + strconv.Itoa(directory)
		cmd.Stdin, cmd.Stdout, cmd.Stderr = streams.Stdin, streams.Stdout, streams.Stderr
		cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: req.Lease.Request.WorkerUID, Gid: req.Lease.Request.WorkerGID, Groups: []uint32{}},
			UseCgroupFD: true, CgroupFD: group.fd, Setpgid: true, Pdeathsig: syscall.SIGKILL}
		if err := ctx.Err(); err != nil {
			unix.Close(group.fd)
			return err
		}
		process = &LinuxWorkerProcess{supervisor: s, command: cmd, group: group, record: record, done: make(chan struct{}), exitCode: -1}
		started := make(chan error, 1)
		committed := make(chan struct{})
		go process.run(ctx, started, committed)
		if err := <-started; err != nil {
			unix.Close(group.fd)
			process = nil
			return ErrAccess
		}
		s.live[record.ExecutionID] = process
		record.State = "running"
		process.record = record
		err = writeProcessRecord(s.directory, record, false)
		close(committed)
		return err
	})
	if err != nil && process != nil {
		stopCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = process.Close(stopCtx)
		return nil, err
	}
	return process, err
}

func validateProcessStreams(streams ProcessStreams) error {
	for i, file := range []*os.File{streams.Stdin, streams.Stdout, streams.Stderr} {
		if file == nil {
			return ErrAccess
		}
		var st unix.Stat_t
		fd := int(file.Fd())
		if unix.Fstat(fd, &st) != nil || (st.Mode&unix.S_IFMT != unix.S_IFIFO &&
			(st.Mode&unix.S_IFMT != unix.S_IFCHR || unix.Major(uint64(st.Rdev)) != 1 || unix.Minor(uint64(st.Rdev)) != 3)) {
			return ErrAccess
		}
		flags, err := unix.FcntlInt(uintptr(fd), unix.F_GETFL, 0)
		if err != nil || i == 0 && flags&unix.O_ACCMODE == unix.O_WRONLY || i != 0 && flags&unix.O_ACCMODE == unix.O_RDONLY {
			return ErrAccess
		}
	}
	return nil
}

func (p *LinuxWorkerProcess) run(ctx context.Context, started chan<- error, committed <-chan struct{}) {
	// Pdeathsig follows the parent OS thread, which must outlive the child.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := verifyProcessLaunchRuntime(); err != nil {
		started <- err
		return
	}
	if err := ctx.Err(); err != nil {
		started <- err
		return
	}
	if err := p.command.Start(); err != nil {
		started <- err
		return
	}
	started <- nil
	<-committed
	cancelled := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			stop, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = p.Close(stop)
		case <-cancelled:
		}
	}()
	_ = p.command.Wait()
	close(cancelled)
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.command.ProcessState != nil {
		p.exitCode = p.command.ProcessState.ExitCode()
	}
	stop, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	p.err = p.group.stop(stop)
	s := p.supervisor
	s.mu.Lock()
	defer s.mu.Unlock()
	if p.err == nil {
		record := p.record
		record.ExitCode = p.exitCode
		record.State = "quiescent"
		p.err = writeProcessRecord(s.directory, record, false)
		if p.err == nil {
			p.err = p.group.remove()
		}
		if p.err == nil {
			record.State = "finished"
			p.err = writeProcessRecord(s.directory, record, false)
		}
	}
	unix.Close(p.group.fd)
	p.group.fd = -1
	delete(s.live, p.record.ExecutionID)
	p.finished = true
	close(p.done)
}

func (p *LinuxWorkerProcess) Wait(ctx context.Context) (int, error) {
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

func (p *LinuxWorkerProcess) Close(ctx context.Context) error {
	if p == nil || p.group == nil || p.done == nil || ctx == nil {
		return ErrAccess
	}
	p.mu.Lock()
	if !p.finished {
		if err := p.group.stop(ctx); err != nil {
			p.mu.Unlock()
			return err
		}
	}
	p.mu.Unlock()
	_, err := p.Wait(ctx)
	return err
}

// Terminate signals the retained leader; cgroup cleanup still follows reaping.
func (p *LinuxWorkerProcess) Terminate(ctx context.Context) error {
	if p == nil || p.command == nil || p.group == nil || p.done == nil || ctx == nil {
		return ErrAccess
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	if p.finished {
		return p.err
	}
	if p.command.Process == nil {
		return ErrAccess
	}
	if err := p.group.verify(); err != nil {
		return err
	}
	err := signalWorkerProcess(ctx, p.command.Process, p.record.Lease.Request.WorkerUID, p.record.Lease.Request.WorkerGID)
	if errors.Is(err, os.ErrProcessDone) {
		return nil
	}
	return err
}

var _ ProcessTerminator = (*LinuxWorkerProcess)(nil)

func (s *LinuxProcessSupervisor) RequireLeaseStopped(ctx context.Context, lease RootLease) error {
	if s == nil || ctx == nil || ctx.Err() != nil {
		return ErrAccess
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return s.auditClosedLease(ctx, lease)
	}
	if err := s.verify(); err != nil {
		return err
	}
	id, err := processLeaseSupervisor(ctx, s.authority.config, lease)
	if err != nil {
		return err
	}
	if id != "" && id != s.configID {
		return ErrUnprovisioned
	}
	records, err := s.records()
	if err != nil {
		return err
	}
	if err := s.verifyRecordedGroups(records); err != nil {
		return err
	}
	for _, process := range s.live {
		if process.record.Lease.Request.Root == lease.Request.Root {
			return ErrAccess
		}
	}
	for _, record := range records {
		if record.Lease.Request.Root == lease.Request.Root {
			if id != s.configID || record.Lease != lease || record.State != "finished" {
				return ErrAccess
			}
			var st unix.Stat_t
			if err := unix.Fstatat(s.root, processGroupName(record.ExecutionID), &st, unix.AT_SYMLINK_NOFOLLOW); !errors.Is(err, unix.ENOENT) {
				return ErrAccess
			}
		}
	}
	return nil
}

func (s *LinuxProcessSupervisor) auditClosedLease(ctx context.Context, lease RootLease) error {
	dir, err := (&RootHelperNonceStore{directory: s.config.StateDirectory}).open()
	if err != nil {
		return err
	}
	defer unix.Close(dir)
	lock, err := lockHelperListenerAt(dir, "process-supervisor")
	if err != nil {
		return err
	}
	defer lock.Close()
	root, err := openProcessCgroupRoot(s.config.CgroupRoot)
	if err != nil {
		return err
	}
	defer unix.Close(root)
	view := &LinuxProcessSupervisor{authority: s.authority, grants: s.grants, config: s.config, configID: s.configID,
		directory: dir, root: root, dirFile: s.dirFile, rootFile: s.rootFile, lock: lock}
	return view.RequireLeaseStopped(ctx, lease)
}

func (s *LinuxProcessSupervisor) retireFinished(records map[string]processRecord) error {
	for id, record := range records {
		if record.State != "finished" {
			continue
		}
		var st unix.Stat_t
		if err := unix.Fstatat(s.root, processGroupName(id), &st, unix.AT_SYMLINK_NOFOLLOW); !errors.Is(err, unix.ENOENT) {
			return ErrAccess
		}
		current, err := readProcessRecord(s.directory, id+".json")
		if err != nil || current != record {
			return ErrLease
		}
		// The durable grant nonce is the execution ID, so retiring liveness state cannot permit a replay.
		if err := unix.Unlinkat(s.directory, id+".json", 0); err != nil {
			return ErrLease
		}
		if err := unix.Fsync(s.directory); err != nil {
			return ErrLease
		}
		delete(records, id)
	}
	return nil
}

func (s *LinuxProcessSupervisor) Close(ctx context.Context) error {
	if s == nil || ctx == nil {
		return ErrAccess
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closing = true
	processes := make([]*LinuxWorkerProcess, 0, len(s.live))
	for _, process := range s.live {
		processes = append(processes, process)
	}
	s.mu.Unlock()
	for _, process := range processes {
		if err := process.Close(ctx); err != nil {
			return err
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	if err := s.recover(ctx); err != nil {
		return err
	}
	s.closeFiles()
	s.closed = true
	return nil
}

func (s *LinuxProcessSupervisor) closeFiles() {
	unix.Close(s.root)
	unix.Close(s.directory)
	s.lock.Close()
}

func (g *linuxProcessGroup) setLimits(processes, memory uint64) error {
	for name, value := range map[string]uint64{"pids.max": processes, "memory.max": memory} {
		if err := g.verify(); err != nil {
			return err
		}
		fd, err := openProcessCgroupControl(g.fd, name)
		if err != nil {
			return err
		}
		data := []byte(strconv.FormatUint(value, 10))
		n, writeErr := unix.Write(fd, data)
		unix.Close(fd)
		if writeErr != nil || n != len(data) {
			return ErrAccess
		}
	}
	return nil
}
