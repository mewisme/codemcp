package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"runtime"
	"syscall"

	"go.mewis.me/codemcp/internal/credentialbroker"
	"go.mewis.me/codemcp/internal/credentialbroker/provision"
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
	socket := flags.String("socket", "", "absolute path to an existing broker-owned runtime directory socket")
	brokerUID := flags.Int("broker-uid", -1, "dedicated broker operating-system UID")
	controllerUID := flags.Int("controller-uid", -1, "trusted controller operating-system UID")
	socketGID := -1
	if runtime.GOOS != "windows" {
		flags.IntVar(&socketGID, "socket-gid", -1, "provisioned Unix socket access group GID (broker-owned setgid directory)")
	}
	status := flags.Bool("status", false, "query broker status as the trusted controller instead of serving")
	diagnose := flags.Bool("diagnose", false, "report nonsecret broker transport and protected-worker readiness for headless diagnostics")
	inspectProvisioning := flags.Bool("inspect-provisioning", false, "read-only check of existing broker provisioning prerequisites (does not install, repair, or uninstall)")
	previewProvisioning := flags.Bool("preview-provisioning", false, "JSON operator review manifest for proposed provisioning; never performs OS changes")
	provisionOperation := flags.String("provision-operation", "", "proposed install, repair or uninstall intention for read-only inspection")
	provisionPlatform := flags.String("provision-platform", "", "target Linux or WSL platform for provisioning preview")
	inspectionAcknowledged := flags.Bool("inspection-acknowledged", false, "acknowledge read-only inspection; not operator authorization")
	brokerAccount := flags.String("broker-account", "", "dedicated broker account for provisioning preview")
	controllerAccount := flags.String("controller-account", "", "dedicated controller account for provisioning preview")
	workerAccount := flags.String("worker-account", "", "dedicated worker account for provisioning preview")
	brokerServiceExecutable := flags.String("broker-service-executable", "", "operator-expected absolute broker service executable for read-only provenance inspection")
	brokerServiceSHA256 := flags.String("broker-service-sha256", "", "operator-expected lowercase SHA-256 digest for broker service executable inspection")
	brokerGID := flags.Int("broker-gid", -1, "broker primary GID for provisioning preview")
	controllerGID := flags.Int("controller-gid", -1, "controller primary GID for provisioning preview")
	workerGID := flags.Int("worker-gid", -1, "worker primary GID for provisioning preview")
	runtimeBroker := flags.String("runtime-broker", "", "broker runtime directory for provisioning preview")
	runtimeController := flags.String("runtime-controller", "", "controller runtime directory for provisioning preview")
	runtimeWorker := flags.String("runtime-worker", "", "worker runtime directory for provisioning preview")
	var operatorConfigRoots []string
	flags.Func("operator-config-root", "operator configuration root to preserve, repeatable for provisioning preview", func(value string) error {
		operatorConfigRoots = append(operatorConfigRoots, value)
		return nil
	})
	verifyStorage := flags.Bool("verify-storage", false, "inspect separately provisioned broker-owned storage without modifying it")
	storageRoot := flags.String("storage-root", "", "absolute broker-owned vault storage root")
	keyFile := flags.String("key-file", "", "absolute path to externally provisioned broker key")
	databaseFile := flags.String("database-file", "", "absolute path to existing broker-owned SQLite database")
	workerUID := flags.Int("worker-uid", -1, "separate native worker operating-system UID for storage boundary verification")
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
		*brokerGID != -1 || *controllerGID != -1 || *workerGID != -1 || *runtimeBroker != "" ||
		*runtimeController != "" || *runtimeWorker != "" || len(operatorConfigRoots) != 0) {
		return errors.New("provisioning preview flags require --preview-provisioning")
	}
	if *previewProvisioning {
		if (*brokerServiceExecutable == "") != (*brokerServiceSHA256 == "") {
			return errors.New("broker service executable and digest must be supplied together for static inspection")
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
			Runtime: provision.OperatorRuntimePaths{Broker: *runtimeBroker, Controller: *runtimeController, Worker: *runtimeWorker},
			Storage: provision.Config{StorageRoot: *storageRoot, KeyPath: *keyFile, DatabasePath: *databaseFile,
				BrokerUID: *brokerUID, ControllerUID: *controllerUID, WorkerUID: *workerUID},
			OperatorConfigRoots: operatorConfigRoots,
			BrokerService: provision.LinuxBrokerServicePolicy{
				ExecStart: *brokerServiceExecutable, SHA256: *brokerServiceSHA256,
			},
		}, provision.PreviewOperatorProvisioning, provision.BuildLinuxOperatorProvisioningPlan)
	}
	if *inspectProvisioning {
		if *socket != "" || socketGID != -1 || pipeName != "" || brokerSID != "" || controllerSID != "" {
			return errors.New("broker transport flags cannot be combined with provisioning inspection")
		}
		if *provisionOperation == "" {
			return errors.New("provisioning inspection requires an explicit operation")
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
