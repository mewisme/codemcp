//go:build linux

package worker

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

func TestCgroupEventsRequireUnambiguousPopulationEvidence(t *testing.T) {
	for _, tc := range []struct {
		body      string
		populated bool
		valid     bool
	}{
		{"populated 0\nfrozen 0\n", false, true},
		{"populated 1\nfrozen 0\n", true, true},
		{"frozen 1\npopulated 0\nfuture_count 9\n", false, true},
		{"", false, false},
		{"frozen 0\n", false, false},
		{"populated 0", false, false},
		{"populated 0\npopulated 1\n", false, false},
		{"populated 0\nfrozen 0\nfrozen 1\n", false, false},
		{"populated 2\n", false, false},
		{"populated -1\n", false, false},
		{"populated 00\n", false, false},
		{"populated 0\nfrozen 9\n", false, false},
		{"populated 0\nunknown invalid\n", false, false},
		{"populated 0\x00\n", false, false},
	} {
		got, err := cgroupPopulated([]byte(tc.body))
		if (err == nil) != tc.valid || err == nil && got != tc.populated {
			t.Errorf("events %q: populated=%v err=%v", tc.body, got, err)
		}
	}
}

func TestSupervisorRejectsUnreviewedWorkspaceBeforeLaunchAdmission(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	cfg, req := launchFixture()
	supervisor := &LinuxProcessSupervisor{authority: &LinuxPrivilegedAuthority{config: cfg}, grants: &HMACGrantAuthority{},
		configID: req.SupervisorID, config: LinuxProcessSupervisorConfig{WorkspaceRoots: []string{"/srv/approved-workspace"}}}
	if process, err := supervisor.Launch(t.Context(), req, ProcessStreams{}); process != nil || !errors.Is(err, ErrGrant) {
		t.Fatalf("unreviewed workspace reached process or descriptor admission: %T %v", process, err)
	}
}

func TestMissingProcessCgroupRequiresDurableQuiescence(t *testing.T) {
	_, base := processRecordFixture()
	for _, tc := range []struct {
		state   string
		file    FileIdentity
		allowed bool
	}{
		{"reserved", FileIdentity{}, true},
		{"reserved", base.Cgroup, false},
		{"running", base.Cgroup, false},
		{"quiescent", base.Cgroup, true},
		{"finished", base.Cgroup, true},
	} {
		record := base
		record.State, record.Cgroup = tc.state, tc.file
		next, err := record.finishAbsentGroup()
		if (err == nil) != tc.allowed {
			t.Errorf("state %s: %v", tc.state, err)
		}
		if err == nil && (next.State != "finished" || next.Lease != record.Lease || next.CgroupRoot != record.CgroupRoot) {
			t.Fatal("absent-group recovery lost authority identity")
		}
	}
}

func processRecordFixture() (Config, processRecord) {
	cfg, launch := launchFixture()
	return cfg, processRecord{Version: 1, ConfigID: strings.Repeat("c", 64), ExecutionID: launch.ExecutionID,
		CommandDigest: strings.Repeat("d", 64), Lease: launch.Lease, CgroupRoot: FileIdentity{Device: 1, Inode: 2},
		Cgroup: FileIdentity{Device: 1, Inode: 3}, State: "running", ExitCode: -1}
}

func TestProcessRecordRefusesLostScopeAndAmbiguousLifecycle(t *testing.T) {
	cfg, base := processRecordFixture()
	for _, state := range []string{"reserved", "running", "quiescent", "finished"} {
		record := base
		record.State = state
		if err := record.validate(cfg, base.ConfigID, base.CgroupRoot); err != nil {
			t.Fatalf("valid %s record rejected: %v", state, err)
		}
	}
	for name, mutate := range map[string]func(*processRecord){
		"version":                  func(r *processRecord) { r.Version++ },
		"config":                   func(r *processRecord) { r.ConfigID = strings.Repeat("e", 64) },
		"execution":                func(r *processRecord) { r.ExecutionID = "../escape" },
		"digest":                   func(r *processRecord) { r.CommandDigest = "" },
		"workspace":                func(r *processRecord) { r.Lease.Request.WorkspaceRoot = cfg.StagingParent },
		"worker":                   func(r *processRecord) { r.Lease.Request.WorkerUID = cfg.ControllerUID },
		"root":                     func(r *processRecord) { r.Lease.File.Inode = 0 },
		"parent":                   func(r *processRecord) { r.CgroupRoot.Inode++ },
		"partial cgroup":           func(r *processRecord) { r.Cgroup.Inode = 0 },
		"missing running cgroup":   func(r *processRecord) { r.Cgroup = FileIdentity{} },
		"missing quiescent cgroup": func(r *processRecord) { r.Cgroup = FileIdentity{}; r.State = "quiescent" },
		"state":                    func(r *processRecord) { r.State = "ready" },
		"exit":                     func(r *processRecord) { r.ExitCode = 256 },
		"live exit":                func(r *processRecord) { r.ExitCode = 0 },
	} {
		t.Run(name, func(t *testing.T) {
			record := base
			mutate(&record)
			if err := record.validate(cfg, base.ConfigID, base.CgroupRoot); !errors.Is(err, ErrLease) {
				t.Fatalf("ambiguous process record admitted: %v", err)
			}
		})
	}
}

func TestProcessRecordRejectsAmbiguousJSON(t *testing.T) {
	_, record := processRecordFixture()
	good, err := json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	got, err := decodeProcessRecord(good)
	if err != nil || got != record {
		t.Fatalf("record did not round trip: %v", err)
	}
	for _, body := range []string{
		`{"state":"running","State":"finished"}`,
		`{"lease":{"File":{"Inode":1,"inode":2}}}`,
		`{"unapproved":true}`, string(good) + " {}", string(good) + " true", "null", strings.Repeat("x", 16385),
	} {
		if _, err := decodeProcessRecord([]byte(body)); !errors.Is(err, ErrLease) {
			t.Fatalf("ambiguous record JSON accepted: %q: %v", body, err)
		}
	}
}

func TestProcessStreamsRejectPrivilegedFilesAndSockets(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	defer w.Close()
	streams := ProcessStreams{Stdin: r, Stdout: w, Stderr: w}
	if err := validateProcessStreams(streams); err != nil {
		t.Fatal(err)
	}
	null, err := os.OpenFile(os.DevNull, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer null.Close()
	if err := validateProcessStreams(ProcessStreams{null, null, null}); err != nil {
		t.Fatal(err)
	}
	regular, err := os.CreateTemp(t.TempDir(), "credential-")
	if err != nil {
		t.Fatal(err)
	}
	defer regular.Close()
	client, server := helperPacketPair(t)
	defer client.Close()
	socket, err := server.File()
	if err != nil {
		t.Fatal(err)
	}
	defer socket.Close()
	for _, bad := range []ProcessStreams{
		{nil, w, w}, {w, w, w}, {r, r, w}, {r, regular, w}, {regular, w, w}, {r, socket, w},
	} {
		if err := validateProcessStreams(bad); !errors.Is(err, ErrAccess) {
			t.Fatalf("privileged or misdirected stream admitted: %v", err)
		}
	}
}

func TestProcessSupervisorRejectsInheritedPrivateDescriptors(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	private, err := os.CreateTemp(t.TempDir(), "private-key-")
	if err != nil {
		t.Fatal(err)
	}
	defer private.Close()
	if err := verifyProcessDescriptorFlags(); err != nil {
		t.Fatalf("fixture already leaks descriptors: %v", err)
	}
	if _, err := unix.FcntlInt(private.Fd(), unix.F_SETFD, 0); err != nil {
		t.Fatal(err)
	}
	defer unix.FcntlInt(private.Fd(), unix.F_SETFD, unix.FD_CLOEXEC)
	if err := verifyProcessDescriptorFlags(); !errors.Is(err, ErrIdentity) {
		t.Fatalf("private descriptor could survive worker exec: %v", err)
	}
	if _, err := unix.FcntlInt(private.Fd(), unix.F_SETFD, unix.FD_CLOEXEC); err != nil {
		t.Fatal(err)
	}
	if err := verifyProcessDescriptorFlags(); err != nil {
		t.Fatal(err)
	}
}

func TestPinnedProcessCommandKeepsDirectoryAndClosesPrivateDescriptors(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	_, req := launchFixture()
	req.Lease.Request.WorkspaceRoot = t.TempDir()
	req.Directory = filepath.Join(req.Lease.Request.WorkspaceRoot, "cwd")
	if err := os.Mkdir(req.Directory, 0700); err != nil {
		t.Fatal(err)
	}
	req.Executable = "/bin/sh"
	private, err := os.CreateTemp(t.TempDir(), "private-key-")
	if err != nil {
		t.Fatal(err)
	}
	defer private.Close()
	req.Arguments = []string{"sh", "-c", "test ! -e /proc/self/fd/" + strconv.Itoa(int(private.Fd())) + " && pwd -P"}
	executable, directory, err := pinProcessCommand(req)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(executable)
	defer unix.Close(directory)
	renamed := req.Directory + "-moved"
	if err := os.Rename(req.Directory, renamed); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(req.Directory, 0700); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("/proc/self/fd/" + strconv.Itoa(executable))
	cmd.Args = req.Arguments
	cmd.Dir = "/proc/self/fd/" + strconv.Itoa(directory)
	cmd.Env = []string{}
	output, err := cmd.Output()
	if err != nil || strings.TrimSpace(string(output)) != renamed {
		t.Fatalf("pinned cwd changed or private descriptor leaked: %s %v", output, err)
	}
}

func TestPinnedProcessCommandRejectsWorkspaceSymlinkEscape(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	_, req := launchFixture()
	req.Lease.Request.WorkspaceRoot = t.TempDir()
	req.Executable = "/bin/sh"
	req.Directory = filepath.Join(req.Lease.Request.WorkspaceRoot, "outside")
	if err := os.Symlink(t.TempDir(), req.Directory); err != nil {
		t.Fatal(err)
	}
	if executable, directory, err := pinProcessCommand(req); !errors.Is(err, ErrUnsafePath) {
		if executable >= 0 {
			unix.Close(executable)
		}
		if directory >= 0 {
			unix.Close(directory)
		}
		t.Fatalf("symlinked working directory admitted: %v", err)
	}
}

func TestProcessCgroupRefusesOrdinaryFilesystemAndUnconfiguredSupervisor(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	dir, err := os.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer dir.Close()
	if _, err := processCgroupIdentity(int(dir.Fd())); !errors.Is(err, ErrIdentity) {
		t.Fatal("ordinary directory became process authority")
	}
	if fd, err := openProcessCgroupRoot(t.TempDir()); !errors.Is(err, ErrUnsafePath) {
		if fd >= 0 {
			unix.Close(fd)
		}
		t.Fatalf("arbitrary cgroup root admitted: %v", err)
	}
	var supervisor LinuxProcessSupervisor
	if _, err := supervisor.Launch(context.Background(), LaunchRequest{}, ProcessStreams{}); !errors.Is(err, ErrGrant) {
		t.Fatal(err)
	}
	if err := supervisor.RequireLeaseStopped(context.Background(), RootLease{}); !errors.Is(err, ErrUnprovisioned) {
		t.Fatal(err)
	}
	if _, err := NewLinuxProcessSupervisor(context.Background(), nil, nil, LinuxProcessSupervisorConfig{}); !errors.Is(err, ErrUnprovisioned) {
		t.Fatal(err)
	}
	var process LinuxWorkerProcess
	if _, err := process.Wait(context.Background()); !errors.Is(err, ErrAccess) {
		t.Fatal(err)
	}
	if err := process.Close(context.Background()); !errors.Is(err, ErrAccess) {
		t.Fatal(err)
	}
	if err := process.Terminate(context.Background()); !errors.Is(err, ErrAccess) {
		t.Fatal(err)
	}
}

func TestLaunchGrantRejectsChangedCommandAndReplay(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	authority, scope, key, _ := workerGrantFixture(t)
	scope.Operation = OperationLaunch
	scope.CommandDigest = strings.Repeat("a", 64)
	proof, err := NewSignedWorkerGrant(scope, key)
	if err != nil {
		t.Fatal(err)
	}
	changed := proof
	changed.Scope.CommandDigest = strings.Repeat("b", 64)
	if err := authority.AuthorizeWorkerGrant(WithSignedWorkerGrant(context.Background(), changed), changed.Scope); !errors.Is(err, ErrGrant) {
		t.Fatalf("changed command retained launch authority: %v", err)
	}
	ctx := WithSignedWorkerGrant(context.Background(), proof)
	if err := authority.AuthorizeWorkerGrant(ctx, scope); err != nil {
		t.Fatal(err)
	}
	if err := authority.AuthorizeWorkerGrant(ctx, scope); !errors.Is(err, ErrGrant) {
		t.Fatalf("launch replay admitted: %v", err)
	}
}

func TestLaunchExecutionIdentityRemainsSingleUseAfterRecordRetirement(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	authority, resourceScope, key, _ := workerGrantFixture(t)
	cfg, req := launchFixture()
	cfg.BrokerUID, cfg.ControllerUID = resourceScope.BrokerUID, resourceScope.ControllerUID
	cfg.BrokerGID, cfg.ControllerGID = cfg.BrokerUID, cfg.ControllerUID
	req.Lease.Request.WorkerUID, req.Lease.Request.WorkerGID = resourceScope.WorkerUID, resourceScope.WorkerGID
	proof, err := NewSignedLaunchGrant(cfg, req, key)
	if err != nil {
		t.Fatal(err)
	}
	if proof.Nonce != req.ExecutionID {
		t.Fatal("execution ID was not the durable replay identity")
	}
	ctx := WithSignedWorkerGrant(context.Background(), proof)
	if _, err := launchGrantForRequest(ctx, proof.Scope, req); err != nil {
		t.Fatal(err)
	}
	if err := authority.AuthorizeWorkerGrant(ctx, proof.Scope); err != nil {
		t.Fatal(err)
	}
	fresh, err := NewSignedLaunchGrant(cfg, req, key)
	if err != nil {
		t.Fatal(err)
	}
	restarted := newHMACGrantAuthority(key, cfg.BrokerUID, cfg.ControllerUID, authority.nonces)
	if err := restarted.AuthorizeWorkerGrant(WithSignedWorkerGrant(context.Background(), fresh), fresh.Scope); !errors.Is(err, ErrGrant) {
		t.Fatalf("retired execution could be relaunched with a fresh signature: %v", err)
	}
	fresh.Nonce = strings.Repeat("b", 32)
	if _, err := launchGrantForRequest(WithSignedWorkerGrant(context.Background(), fresh), fresh.Scope, req); !errors.Is(err, ErrGrant) {
		t.Fatalf("unrelated replay identity admitted: %v", err)
	}
}

func TestProcessSupervisorRegistrationPreservesReleaseFenceAcrossReplacement(t *testing.T) {
	authority := &LinuxPrivilegedAuthority{}
	first := &LinuxProcessSupervisor{}
	if !bindProcessSupervisor(authority, first) {
		t.Fatal("initial registration failed")
	}
	second := &LinuxProcessSupervisor{}
	if bindProcessSupervisor(authority, second) {
		t.Fatal("live supervisor was replaced")
	}
	first.mu.Lock()
	first.closed = true
	first.mu.Unlock()
	if authority.processes.Load() != first {
		t.Fatal("closed authority lost its release fence")
	}
	if !bindProcessSupervisor(authority, second) || authority.processes.Load() != second {
		t.Fatal("cleanly closed supervisor could not be replaced atomically")
	}
	if bindProcessSupervisor(authority, &LinuxProcessSupervisor{}) {
		t.Fatal("replacement admitted a concurrent owner")
	}
}

func TestPinnedProcessScriptSurvivesReplacementWithoutPrivateDescriptorLeak(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	_, req := launchFixture()
	req.Lease.Request.WorkspaceRoot = t.TempDir()
	req.Directory = req.Lease.Request.WorkspaceRoot
	req.Executable = filepath.Join(req.Directory, "script")
	req.Arguments = []string{"script"}
	private, err := os.CreateTemp(t.TempDir(), "private-key-")
	if err != nil {
		t.Fatal(err)
	}
	defer private.Close()
	privateFD, err := unix.FcntlInt(private.Fd(), unix.F_DUPFD_CLOEXEC, 64)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(privateFD)
	script := "#!/bin/sh\ntest ! -e /proc/self/fd/" + strconv.Itoa(privateFD) + " || exit 19\nprintf 'pinned-script\\n'\n"
	if err := os.WriteFile(req.Executable, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	executable, directory, err := pinProcessCommand(req)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(executable)
	defer unix.Close(directory)
	pinned, err := openPinnedProcessScript(executable)
	if err != nil || pinned == nil {
		t.Fatalf("script descriptor not pinned: %v", err)
	}
	defer pinned.Close()
	if err := os.Rename(req.Executable, req.Executable+".old"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(req.Executable, []byte("#!/bin/sh\nprintf 'replacement\\n'\n"), 0700); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("/proc/self/fd/3")
	cmd.Args = req.Arguments
	cmd.Dir = "/proc/self/fd/" + strconv.Itoa(directory)
	cmd.Env = []string{}
	cmd.ExtraFiles = []*os.File{pinned}
	output, err := cmd.Output()
	if err != nil || string(output) != "pinned-script\n" {
		t.Fatalf("script changed or inherited private descriptor: %s %v", output, err)
	}
}

func TestFinishedProcessRetirementPreservesUncertainRecords(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	if os.Geteuid() != 0 {
		t.Skip("root-owned journal fixture requires UID 0; does not establish cgroup authority")
	}
	state, err := os.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer state.Close()
	groups, err := os.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer groups.Close()
	supervisor := &LinuxProcessSupervisor{directory: int(state.Fd()), root: int(groups.Fd())}
	_, base := processRecordFixture()
	records := make(map[string]processRecord)
	for i, lifecycle := range []string{"finished", "running", "quiescent"} {
		record := base
		record.ExecutionID = strings.Repeat(strconv.Itoa(i+1), 32)
		record.State = lifecycle
		if err := writeProcessRecord(supervisor.directory, record, true); err != nil {
			t.Fatal(err)
		}
		records[record.ExecutionID] = record
	}
	if err := supervisor.retireFinished(records); err != nil {
		t.Fatal(err)
	}
	if len(records) != 2 {
		t.Fatal("retirement changed unfinished records")
	}
	for _, record := range records {
		if got, err := readProcessRecord(supervisor.directory, record.ExecutionID+".json"); err != nil || got != record {
			t.Fatal("unfinished journal state changed")
		}
	}
}
