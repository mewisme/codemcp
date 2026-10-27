package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"runtime"
	"strings"
	"syscall"

	"go.mewis.me/codemcp/internal/credentialbroker"
	"go.mewis.me/codemcp/internal/credentialbroker/provision"
	"go.mewis.me/codemcp/internal/credentialbroker/worker"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:]); err != nil {
		_, _ = fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string) error {
	flags := flag.NewFlagSet("credentialbroker", flag.ContinueOnError)
	servicePolicy := flags.String("service-policy", "", "root-owned broker service policy at its fixed installation path")
	socket := flags.String("socket", "", "absolute path to an existing broker-owned runtime directory socket")
	brokerUID := flags.Int("broker-uid", -1, "dedicated broker operating-system UID")
	controllerUID := flags.Int("controller-uid", -1, "trusted controller operating-system UID")
	socketGID := -1
	if runtime.GOOS != "windows" {
		flags.IntVar(&socketGID, "socket-gid", -1, "provisioned Unix socket access group GID (broker-owned setgid directory)")
	}
	status := flags.Bool("status", false, "query broker status as the trusted controller instead of serving")
	diagnose := flags.Bool("diagnose", false, "report nonsecret broker transport and protected-worker readiness for headless diagnostics")
	diagnoseWorker := flags.Bool("diagnose-worker-operations", false, "inspect Windows worker prerequisites without IPC calls or native service operations; always NOT_READY")
	inspectProvisioning := flags.Bool("inspect-provisioning", false, "read-only check of existing broker provisioning prerequisites (does not install, repair, or uninstall)")
	previewProvisioning := flags.Bool("preview-provisioning", false, "JSON operator review manifest for proposed provisioning; never performs OS changes")
	serveScoped := flags.Bool("serve-scoped-inspection", false, "serve authenticated Linux scope.inspect requests as the independently provisioned broker principal; always NOT_READY")
	serveWorker := flags.Bool("serve-worker-operations", false, "serve authenticated Linux worker provisioning, verification and release operations")
	callWorker := flags.Bool("call-worker-operation", false, "invoke one authenticated Linux worker operation as the trusted controller")
	workerOperation := flags.String("worker-operation", "", "exact worker.provision, worker.verify or worker.release operation")
	workerControllerKey := flags.String("worker-controller-key-file", "", "preprovisioned controller-owned private 32-byte worker operation signing key")
	workerWorkspaceID := flags.String("worker-workspace-id", "", "exact worker operation workspace identity")
	workerAttemptID := flags.String("worker-attempt-id", "", "exact worker operation attempt identity")
	workerWorkspaceRoot := flags.String("worker-workspace-root", "", "canonical absolute workspace root for worker operation")
	workerResourceRoot := flags.String("worker-resource-root", "", "canonical absolute private worker resource root")
	inspectScope := flags.Bool("inspect-scope", false, "query the independently provisioned scoped broker as a trusted controller; always NOT_READY")
	scopeKey := flags.String("scope-auth-key-file", "", "broker-owned private 32-byte HMAC key file for scoped inspection")
	scopeNonce := flags.String("scope-nonce-dir", "", "preprovisioned broker-owned private durable nonce directory")
	scopeDomain := flags.String("scope-domain", "", "trusted scoped-inspection domain")
	scopeAccount := flags.String("scope-account", "", "trusted scoped-inspection account")
	scopeName := flags.String("scope-name", "", "trusted scoped-inspection name")
	workerGrantKey := flags.String("worker-grant-key-file", "", "preprovisioned broker-owned 32-byte worker grant key")
	workerGrantNonceDir := flags.String("worker-grant-nonce-dir", "", "preprovisioned broker-owned durable worker grant replay directory")
	workerLeaseDir := flags.String("worker-lease-dir", "", "broker-owned resource lease directory for worker service or helper provisioning review")
	workerStagingParent := flags.String("worker-staging-parent", "", "controller-owned staging parent for worker service or helper provisioning review")
	workerHelperPath := flags.String("worker-helper-path", "", "operator-pinned privileged worker helper executable")
	workerSupervisorID := flags.String("worker-supervisor-id", "", "operator-provisioned native process supervisor configuration digest; requires worker service")
	provisionOperation := flags.String("provision-operation", "", "proposed install, repair or uninstall intention for read-only inspection")
	provisionPlatform := flags.String("provision-platform", "", "target Linux or WSL platform for provisioning preview")
	inspectionAcknowledged := flags.Bool("inspection-acknowledged", false, "acknowledge read-only inspection; not operator authorization")
	brokerAccount := flags.String("broker-account", "", "dedicated broker account for provisioning preview")
	controllerAccount := flags.String("controller-account", "", "dedicated controller account for provisioning preview")
	workerAccount := flags.String("worker-account", "", "dedicated worker account for provisioning preview")
	brokerServiceExecutable := flags.String("broker-service-executable", "", "operator-expected absolute broker service executable for read-only provenance inspection")
	brokerServiceSHA256 := flags.String("broker-service-sha256", "", "operator-expected lowercase SHA-256 digest for broker service executable inspection")
	brokerServiceConfigSHA256 := flags.String("broker-service-config-sha256", "", "operator-pinned root-owned broker service policy SHA-256 for provisioning review")
	helperExecutable := flags.String("helper-executable", "", "operator-pinned absolute root helper executable for read-only provisioning review")
	helperSHA256 := flags.String("helper-sha256", "", "operator-pinned root helper executable SHA-256")
	helperConfigSHA256 := flags.String("helper-config-sha256", "", "operator-pinned root helper private runtime policy SHA-256")
	helperSocket := flags.String("helper-socket", "", "expected read-only root helper Unix socket endpoint")
	helperReplayDir := flags.String("helper-replay-dir", "", "expected independent root-owned helper replay directory")
	helperProcessState := flags.String("helper-process-state-dir", "", "operator-proposed root-owned process journal directory for helper review")
	helperProcessCgroup := flags.String("helper-process-cgroup-root", "", "operator-proposed dedicated cgroup v2 subtree for helper review")
	helperProcessLimit := flags.Uint64("helper-process-max-processes", 0, "operator-proposed maximum native worker process count")
	helperProcessMemory := flags.Uint64("helper-process-max-memory-bytes", 0, "operator-proposed native worker memory limit in bytes")
	var helperProcessWorkspaces []string
	flags.Func("helper-process-workspace-root", "exact operator-approved native worker workspace root; repeatable", func(value string) error {
		helperProcessWorkspaces = append(helperProcessWorkspaces, value)
		return nil
	})
	brokerGID := flags.Int("broker-gid", -1, "broker primary GID for provisioning preview or worker service")
	controllerGID := flags.Int("controller-gid", -1, "controller primary GID for provisioning review, worker service or invocation")
	workerGID := flags.Int("worker-gid", -1, "worker primary GID for provisioning review or worker invocation")
	runtimeBroker := flags.String("runtime-broker", "", "broker runtime directory for provisioning preview")
	runtimeController := flags.String("runtime-controller", "", "controller runtime directory for provisioning preview")
	runtimeWorker := flags.String("runtime-worker", "", "worker runtime directory for provisioning preview")
	provisionSocketPath := flags.String("provision-socket-path", "", "proposed broker Unix socket endpoint for read-only OS access review")
	provisionSocketGroup := flags.String("provision-socket-group", "", "separate controller socket-access group for read-only provisioning review")
	provisionSocketGID := flags.Int("provision-socket-gid", -1, "dedicated Unix socket-access group GID for read-only provisioning review")
	var operatorConfigRoots []string
	flags.Func("operator-config-root", "operator configuration root to preserve, repeatable for provisioning review or worker service", func(value string) error {
		operatorConfigRoots = append(operatorConfigRoots, value)
		return nil
	})
	verifyStorage := flags.Bool("verify-storage", false, "inspect separately provisioned broker-owned storage without modifying it")
	storageRoot := flags.String("storage-root", "", "absolute broker-owned vault storage root")
	keyFile := flags.String("key-file", "", "absolute path to externally provisioned broker key")
	databaseFile := flags.String("database-file", "", "absolute path to existing broker-owned SQLite database")
	workerUID := flags.Int("worker-uid", -1, "separate native worker UID for storage verification or worker invocation")
	var pipeName, brokerSID, controllerSID string
	if runtime.GOOS == "windows" {
		flags.StringVar(&pipeName, "pipe-name", "", "local named pipe path for the readiness broker")
		flags.StringVar(&brokerSID, "broker-sid", "", "dedicated broker process SID")
		flags.StringVar(&controllerSID, "controller-sid", "", "trusted controller process SID")
	}
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected positional arguments")
	}
	servicePolicySet := false
	flags.Visit(func(f *flag.Flag) {
		if f.Name == "service-policy" {
			servicePolicySet = true
		}
	})
	if servicePolicySet {
		if flags.NFlag() != 1 || *servicePolicy == "" {
			return errors.New("service policy cannot be combined with other broker modes or configuration")
		}
		return runServicePolicy(ctx, *servicePolicy)
	}
	if *brokerServiceConfigSHA256 != "" && !*previewProvisioning {
		return errors.New("broker service policy digest requires --preview-provisioning")
	}
	helperProcessSpecified := false
	flags.Visit(func(f *flag.Flag) {
		if strings.HasPrefix(f.Name, "helper-process-") {
			helperProcessSpecified = true
		}
	})
	if helperProcessSpecified && !*previewProvisioning {
		return errors.New("helper process review flags require --preview-provisioning")
	}
	if *diagnoseWorker {
		if runtime.GOOS != "windows" {
			return credentialbroker.ErrUnsupported
		}
		var conflicting bool
		flags.Visit(func(f *flag.Flag) {
			if f.Name != "diagnose-worker-operations" && f.Name != "inspection-acknowledged" {
				conflicting = true
			}
		})
		if conflicting || !*inspectionAcknowledged {
			return errors.New("worker diagnostics on Windows require only --diagnose-worker-operations and --inspection-acknowledged")
		}
		return emitWindowsWorkerDiagnostic(ctx, os.Stdout, inspectWindowsWorkerProvisioning)
	}
	if runtime.GOOS == "windows" && (*serveWorker || *callWorker) {
		return errWindowsWorkerUnavailable
	}
	if *serveWorker {
		if *callWorker || *workerOperation != "" || *workerControllerKey != "" || *workerWorkspaceID != "" ||
			*workerAttemptID != "" || *workerWorkspaceRoot != "" || *workerResourceRoot != "" ||
			*status || *diagnose || *inspectProvisioning || *previewProvisioning || *verifyStorage || *serveScoped || *inspectScope ||
			*scopeKey != "" || *scopeNonce != "" || *scopeDomain != "" || *scopeAccount != "" || *scopeName != "" ||
			*storageRoot != "" || *keyFile != "" || *databaseFile != "" || *workerUID != -1 ||
			*provisionOperation != "" || *provisionPlatform != "" || *inspectionAcknowledged ||
			*brokerAccount != "" || *controllerAccount != "" || *workerAccount != "" ||
			*brokerServiceExecutable != "" || *brokerServiceSHA256 != "" || *helperExecutable != "" ||
			*helperSHA256 != "" || *helperConfigSHA256 != "" || *helperSocket != "" || *helperReplayDir != "" ||
			*workerGID != -1 || *runtimeBroker != "" || *runtimeController != "" || *runtimeWorker != "" ||
			*provisionSocketPath != "" || *provisionSocketGroup != "" || *provisionSocketGID != -1 ||
			pipeName != "" || brokerSID != "" || controllerSID != "" ||
			*workerGrantKey == "" || *workerGrantNonceDir == "" || *workerLeaseDir == "" ||
			*workerStagingParent == "" || *workerHelperPath == "" || *brokerGID <= 0 || *controllerGID <= 0 ||
			uint64(*brokerGID) > uint64(^uint32(0)) || uint64(*controllerGID) > uint64(^uint32(0)) ||
			len(operatorConfigRoots) == 0 {
			return errors.New("worker service requires only its transport and complete preprovisioned identity, key, lease, helper and operator root configuration")
		}
		return serveWorkerOperations(ctx, credentialbroker.Config{
			SocketPath: *socket, BrokerUID: *brokerUID, ControllerUID: *controllerUID, SocketGID: socketGID,
		}, workerServiceOptions{
			BrokerGID: uint32(*brokerGID), ControllerGID: uint32(*controllerGID),
			GrantKeyPath: *workerGrantKey, GrantNonceDir: *workerGrantNonceDir,
			LeaseDir: *workerLeaseDir, StagingParent: *workerStagingParent,
			HelperPath: *workerHelperPath, OperatorConfigRoots: operatorConfigRoots,
			SupervisorID: *workerSupervisorID,
		})
	}
	if *workerGrantKey != "" || *workerGrantNonceDir != "" || *workerHelperPath != "" || *workerSupervisorID != "" ||
		(!*previewProvisioning && (*workerLeaseDir != "" || *workerStagingParent != "")) {
		return errors.New("worker service configuration requires --serve-worker-operations")
	}
	if *callWorker {
		if *socket == "" || *brokerUID <= 0 || *controllerUID <= 0 || socketGID <= 0 ||
			*workerOperation == "" || *workerControllerKey == "" || *workerWorkspaceID == "" ||
			*workerAttemptID == "" || *workerWorkspaceRoot == "" || *workerResourceRoot == "" {
			return errors.New("worker operation invocation requires an explicit operation, complete scope, controller-owned signing key and broker transport identity")
		}
		if *status || *diagnose || *inspectProvisioning || *previewProvisioning || *verifyStorage || *serveScoped || *inspectScope ||
			*scopeKey != "" || *scopeNonce != "" || *scopeDomain != "" || *scopeAccount != "" || *scopeName != "" ||
			*storageRoot != "" || *keyFile != "" || *databaseFile != "" ||
			*provisionOperation != "" || *provisionPlatform != "" || *inspectionAcknowledged ||
			*brokerAccount != "" || *controllerAccount != "" || *workerAccount != "" ||
			*brokerServiceExecutable != "" || *brokerServiceSHA256 != "" || *helperExecutable != "" ||
			*helperSHA256 != "" || *helperConfigSHA256 != "" || *helperSocket != "" || *helperReplayDir != "" ||
			*brokerGID != -1 || *runtimeBroker != "" || *runtimeController != "" || *runtimeWorker != "" ||
			*provisionSocketPath != "" || *provisionSocketGroup != "" || *provisionSocketGID != -1 ||
			len(operatorConfigRoots) != 0 || pipeName != "" || brokerSID != "" || controllerSID != "" ||
			*controllerGID <= 0 || *workerUID <= 0 || *workerGID <= 0 ||
			uint64(*controllerGID) > uint64(^uint32(0)) || uint64(*workerUID) > uint64(^uint32(0)) ||
			uint64(*workerGID) > uint64(^uint32(0)) {
			return errors.New("worker operation requires only its authenticated controller identity, exact worker scope and broker transport flags")
		}
		if err := callTrustedWorkerOperation(ctx, credentialbroker.Config{
			SocketPath: *socket, BrokerUID: *brokerUID, ControllerUID: *controllerUID, SocketGID: socketGID,
		}, workerControllerOptions{
			Operation: *workerOperation, KeyPath: *workerControllerKey, ControllerGID: uint32(*controllerGID),
			WorkspaceID: *workerWorkspaceID, AttemptID: *workerAttemptID, WorkspaceRoot: *workerWorkspaceRoot,
			Root: *workerResourceRoot, WorkerUID: uint32(*workerUID), WorkerGID: uint32(*workerGID),
		}); err != nil {
			return err
		}
		_, err := fmt.Fprintln(os.Stdout, "WORKER_OPERATION_OK; NATIVE_NOT_READY")
		return err
	}
	if *workerOperation != "" || *workerControllerKey != "" || *workerWorkspaceID != "" ||
		*workerAttemptID != "" || *workerWorkspaceRoot != "" || *workerResourceRoot != "" {
		return errors.New("worker operation scope and signing key require --call-worker-operation")
	}
	if !*serveScoped && !*inspectScope && (*scopeKey != "" || *scopeNonce != "" || *scopeDomain != "" || *scopeAccount != "" || *scopeName != "") {
		return errors.New("scoped inspection configuration requires --serve-scoped-inspection or --inspect-scope")
	}
	if *inspectScope {
		if *serveScoped || *status || *diagnose || *inspectProvisioning || *previewProvisioning || *verifyStorage ||
			*scopeNonce != "" || *storageRoot != "" || *keyFile != "" || *databaseFile != "" || *workerUID != -1 ||
			*provisionOperation != "" || *provisionPlatform != "" || *inspectionAcknowledged ||
			*brokerAccount != "" || *controllerAccount != "" || *workerAccount != "" ||
			*brokerServiceExecutable != "" || *brokerServiceSHA256 != "" ||
			*helperExecutable != "" || *helperSHA256 != "" || *helperConfigSHA256 != "" || *helperSocket != "" || *helperReplayDir != "" ||
			*brokerGID != -1 || *controllerGID != -1 || *workerGID != -1 ||
			*runtimeBroker != "" || *runtimeController != "" || *runtimeWorker != "" ||
			*provisionSocketPath != "" || *provisionSocketGroup != "" || *provisionSocketGID != -1 ||
			len(operatorConfigRoots) != 0 || pipeName != "" || brokerSID != "" || controllerSID != "" {
			return errors.New("scoped inspection query cannot be combined with server, diagnostics, provisioning or storage operations")
		}
		status, err := queryScopedInspection(ctx, credentialbroker.Config{
			SocketPath: *socket, BrokerUID: *brokerUID, ControllerUID: *controllerUID, SocketGID: socketGID,
		}, scopedServerOptions{KeyPath: *scopeKey,
			Scope: credentialbroker.OperationScope{Domain: *scopeDomain, Account: *scopeAccount, Name: *scopeName}})
		if err != nil {
			return err
		}
		_, err = fmt.Fprintln(os.Stdout, status.State)
		return err
	}
	if *serveScoped {
		if *status || *diagnose || *inspectProvisioning || *previewProvisioning || *verifyStorage ||
			*storageRoot != "" || *keyFile != "" || *databaseFile != "" || *workerUID != -1 ||
			*provisionOperation != "" || *provisionPlatform != "" || *inspectionAcknowledged ||
			*brokerAccount != "" || *controllerAccount != "" || *workerAccount != "" ||
			*brokerServiceExecutable != "" || *brokerServiceSHA256 != "" ||
			*helperExecutable != "" || *helperSHA256 != "" || *helperConfigSHA256 != "" || *helperSocket != "" || *helperReplayDir != "" ||
			*brokerGID != -1 || *controllerGID != -1 || *workerGID != -1 ||
			*runtimeBroker != "" || *runtimeController != "" || *runtimeWorker != "" ||
			*provisionSocketPath != "" || *provisionSocketGroup != "" || *provisionSocketGID != -1 ||
			len(operatorConfigRoots) != 0 || pipeName != "" || brokerSID != "" || controllerSID != "" {
			return errors.New("scoped inspection service cannot be combined with diagnostic, provisioning or storage operations")
		}
		return serveScopedInspection(ctx, credentialbroker.Config{
			SocketPath: *socket, BrokerUID: *brokerUID, ControllerUID: *controllerUID, SocketGID: socketGID,
		}, scopedServerOptions{KeyPath: *scopeKey, NonceDir: *scopeNonce,
			Scope: credentialbroker.OperationScope{Domain: *scopeDomain, Account: *scopeAccount, Name: *scopeName}})
	}
	if (*status && (*verifyStorage || *inspectProvisioning || *previewProvisioning)) ||
		(*diagnose && (*status || *verifyStorage || *inspectProvisioning || *previewProvisioning)) ||
		(*verifyStorage && (*inspectProvisioning || *previewProvisioning)) ||
		(*inspectProvisioning && *previewProvisioning) {
		return errors.New("broker status, diagnostics, protected storage verification and provisioning reviews are separate operations")
	}
	if !*inspectProvisioning && !*previewProvisioning && (*provisionOperation != "" || *inspectionAcknowledged) {
		return errors.New("provisioning review flags require --inspect-provisioning or --preview-provisioning")
	}
	if !*previewProvisioning && (*provisionPlatform != "" || *brokerAccount != "" || *controllerAccount != "" || *workerAccount != "" ||
		*brokerServiceExecutable != "" || *brokerServiceSHA256 != "" ||
		*helperExecutable != "" || *helperSHA256 != "" || *helperConfigSHA256 != "" || *helperSocket != "" || *helperReplayDir != "" ||
		*brokerGID != -1 || *controllerGID != -1 || *workerGID != -1 || *runtimeBroker != "" ||
		*runtimeController != "" || *runtimeWorker != "" || *provisionSocketPath != "" ||
		*provisionSocketGroup != "" || *provisionSocketGID != -1 || len(operatorConfigRoots) != 0) {
		return errors.New("provisioning preview flags require --preview-provisioning")
	}
	if *previewProvisioning {
		var helperReview *provision.LinuxWorkerHelperPolicy
		if *helperExecutable != "" || *helperSHA256 != "" || *helperConfigSHA256 != "" || *helperSocket != "" || *helperReplayDir != "" || *workerStagingParent != "" || *workerLeaseDir != "" || helperProcessSpecified {
			if *helperExecutable == "" || *helperSHA256 == "" || *helperConfigSHA256 == "" || *helperSocket == "" || *helperReplayDir == "" || *workerStagingParent == "" || *workerLeaseDir == "" {
				return errors.New("root helper provisioning preview requires executable, executable digest, private policy digest, socket, replay directory, worker staging parent and lease directory together")
			}
			helperReview = &provision.LinuxWorkerHelperPolicy{
				ExecStart: *helperExecutable, SHA256: *helperSHA256, ConfigSHA256: *helperConfigSHA256,
				SocketPath: *helperSocket, ReplayDirectory: *helperReplayDir,
				StagingParent: *workerStagingParent, LeaseDirectory: *workerLeaseDir,
			}
			if helperProcessSpecified {
				process := worker.LinuxProcessSupervisorConfig{StateDirectory: *helperProcessState, CgroupRoot: *helperProcessCgroup,
					MaxProcesses: *helperProcessLimit, MaxMemoryBytes: *helperProcessMemory, WorkspaceRoots: helperProcessWorkspaces}
				if process.Validate() != nil {
					return errors.New("helper process review requires canonical state/cgroup paths, bounded positive process and memory limits, and workspace roots together")
				}
				helperReview.Process = &process
			}
		}
		var socketReview *provision.OperatorSocketAccess
		if *provisionSocketPath != "" || *provisionSocketGroup != "" || *provisionSocketGID != -1 {
			if *provisionSocketPath == "" || *provisionSocketGroup == "" || *provisionSocketGID <= 0 {
				return errors.New("provisioning socket review requires endpoint, dedicated group name and positive GID together")
			}
			socketReview = &provision.OperatorSocketAccess{Path: *provisionSocketPath,
				Group: *provisionSocketGroup, GID: *provisionSocketGID}
		}
		if (*brokerServiceExecutable == "") != (*brokerServiceSHA256 == "") {
			return errors.New("broker service executable and digest must be supplied together for static inspection")
		}
		if *brokerServiceConfigSHA256 != "" && (*brokerServiceExecutable == "" || socketReview == nil) {
			return errors.New("broker service policy digest requires executable provenance and complete socket review")
		}
		if *socket != "" || socketGID != -1 || pipeName != "" || brokerSID != "" || controllerSID != "" {
			return errors.New("broker transport flags cannot be combined with provisioning preview")
		}
		return emitProvisioningPreview(ctx, os.Stdout, provision.OperatorPreviewRequest{
			Operation: provision.Operation(*provisionOperation), Platform: provision.OperatorPlatform(*provisionPlatform),
			InspectionAcknowledged: *inspectionAcknowledged,
			Principals: provision.OperatorPrincipals{
				Broker:     provision.ExpectedPrincipal{Account: *brokerAccount, UID: *brokerUID, GID: *brokerGID},
				Controller: provision.ExpectedPrincipal{Account: *controllerAccount, UID: *controllerUID, GID: *controllerGID},
				Worker:     provision.ExpectedPrincipal{Account: *workerAccount, UID: *workerUID, GID: *workerGID},
			},
			Runtime:      provision.OperatorRuntimePaths{Broker: *runtimeBroker, Controller: *runtimeController, Worker: *runtimeWorker},
			SocketAccess: socketReview,
			Storage: provision.Config{StorageRoot: *storageRoot, KeyPath: *keyFile, DatabasePath: *databaseFile,
				BrokerUID: *brokerUID, ControllerUID: *controllerUID, WorkerUID: *workerUID},
			OperatorConfigRoots: operatorConfigRoots,
			BrokerService: provision.LinuxBrokerServicePolicy{
				ExecStart: *brokerServiceExecutable, SHA256: *brokerServiceSHA256, ConfigSHA256: *brokerServiceConfigSHA256,
			},
			WorkerHelper: helperReview,
		}, provision.PreviewOperatorProvisioning, provision.BuildLinuxOperatorProvisioningPlan)
	}
	if *inspectProvisioning {
		if *socket != "" || socketGID != -1 || pipeName != "" || brokerSID != "" || controllerSID != "" {
			return errors.New("broker transport flags cannot be combined with provisioning inspection")
		}
		if *provisionOperation == "" {
			return errors.New("provisioning inspection requires an explicit operation")
		}
		if runtime.GOOS == "windows" {
			if !*inspectionAcknowledged {
				return errors.New("provisioning inspection on Windows requires --inspection-acknowledged")
			}
			if *provisionPlatform != "" || *brokerAccount != "" || *controllerAccount != "" || *workerAccount != "" ||
				*brokerServiceExecutable != "" || *brokerServiceSHA256 != "" || *helperExecutable != "" ||
				*helperSHA256 != "" || *helperConfigSHA256 != "" || *helperSocket != "" || *helperReplayDir != "" ||
				*brokerGID != -1 || *controllerGID != -1 || *workerGID != -1 || *runtimeBroker != "" ||
				*runtimeController != "" || *runtimeWorker != "" || *provisionSocketPath != "" ||
				*provisionSocketGroup != "" || *provisionSocketGID != -1 || *storageRoot != "" || *keyFile != "" ||
				*databaseFile != "" || *workerUID != -1 || *brokerUID != -1 || *controllerUID != -1 || len(operatorConfigRoots) != 0 {
				return errors.New("provisioning review flags for Linux cannot be combined with Windows provisioning inspection")
			}
			return emitWindowsProvisioningInspection(ctx, os.Stdout, *provisionOperation)
		}
		return emitProvisioningInspection(ctx, os.Stdout, provision.ReadinessRequest{
			Operation: provision.Operation(*provisionOperation), InspectionAcknowledged: *inspectionAcknowledged,
			Storage: provision.Config{StorageRoot: *storageRoot, KeyPath: *keyFile, DatabasePath: *databaseFile,
				BrokerUID: *brokerUID, ControllerUID: *controllerUID, WorkerUID: *workerUID},
		}, provision.VerifyReadiness)
	}
	if *verifyStorage {
		if *socket != "" || socketGID != -1 || pipeName != "" || brokerSID != "" || controllerSID != "" {
			return errors.New("broker transport flags cannot be combined with --verify-storage")
		}
		err := provision.ValidateStorage(provision.Config{
			StorageRoot: *storageRoot, KeyPath: *keyFile, DatabasePath: *databaseFile,
			BrokerUID: *brokerUID, ControllerUID: *controllerUID, WorkerUID: *workerUID,
		})
		if err != nil {
			return err
		}
		_, err = fmt.Fprintln(os.Stdout, "BROKER_STORAGE_VALIDATED; NATIVE_NOT_READY")
		return err
	}
	if *storageRoot != "" || *keyFile != "" || *databaseFile != "" || *workerUID != -1 {
		return errors.New("broker storage flags require --verify-storage")
	}
	config := credentialbroker.Config{
		SocketPath: *socket, BrokerUID: *brokerUID, ControllerUID: *controllerUID, SocketGID: socketGID,
		PipeName: pipeName, BrokerSID: brokerSID, ControllerSID: controllerSID,
	}
	if *status {
		result, err := credentialbroker.QueryStatus(ctx, config)
		if err != nil {
			return err
		}
		_, err = fmt.Fprintln(os.Stdout, result.State)
		return err
	}
	if *diagnose {
		return emitBrokerDiagnostic(ctx, os.Stdout, config, credentialbroker.QueryStatus)
	}
	return credentialbroker.ServeStatus(ctx, config)
}
