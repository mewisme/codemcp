package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"runtime"
	"strconv"
	"syscall"

	"go.mewis.me/codemcp/internal/credentialbroker/platform"
)

var errInspectionUnavailable = errors.New("broker platform: independently verified OS service and IPC are not available")

type platformDiagnostic struct {
	Platform           string `json:"platform"`
	PrincipalsVerified bool   `json:"principals_verified"`
	ServiceVerified    bool   `json:"service_verified"`
	EndpointVerified   bool   `json:"endpoint_verified"`
	NativeWorkerReady  bool   `json:"native_worker_ready"`
	Blocker            string `json:"blocker"`
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:], os.Stdout, platform.Inspect); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

// Inspect only reads existing OS metadata. It does not create services,
// request host privileges, disclose protected files or enable native workers.
func run(ctx context.Context, args []string, out io.Writer, inspect func(platform.Config) (platform.Report, error)) error {
	if ctx == nil || ctx.Err() != nil || out == nil || inspect == nil {
		return errInspectionUnavailable
	}
	f := flag.NewFlagSet("brokerplatform", flag.ContinueOnError)
	f.SetOutput(io.Discard)
	only := f.Bool("inspect", false, "report read-only platform OS principal/service/IPC metadata")
	var cfg platform.Config
	f.StringVar(&cfg.Principals.Broker, "broker", "", "preinstalled protected broker OS account or SID")
	f.StringVar(&cfg.Principals.Controller, "controller", "", "preinstalled trusted controller OS account or SID")
	f.StringVar(&cfg.Principals.Worker, "worker", "", "preinstalled native worker OS account or SID")
	f.StringVar(&cfg.Endpoint, "endpoint", "", "existing broker Unix socket or Windows named pipe")
	f.StringVar(&cfg.HelperPath, "helper", "", "existing verified broker helper executable")
	f.StringVar(&cfg.ServiceDefinition, "service", "", "existing SCM service or launchd plist")
	f.StringVar(&cfg.LinuxStorage.Root, "storage-root", "", "existing protected Linux broker storage directory")
	f.StringVar(&cfg.LinuxStorage.KeyPath, "key-path", "", "existing protected Linux key file")
	f.StringVar(&cfg.LinuxStorage.DatabasePath, "database-path", "", "existing broker database")
	if err := f.Parse(args); err != nil || f.NArg() != 0 || !*only || cfg.Principals.Broker == "" || cfg.Principals.Controller == "" || cfg.Principals.Worker == "" {
		return errInspectionUnavailable
	}
	if cfg.Principals.Broker == cfg.Principals.Controller || cfg.Principals.Broker == cfg.Principals.Worker ||
		cfg.Principals.Controller == cfg.Principals.Worker {
		return errInspectionUnavailable
	}
	if runtime.GOOS == "linux" {
		if cfg.Endpoint != "" || cfg.HelperPath != "" || cfg.ServiceDefinition != "" ||
			cfg.LinuxStorage.Root == "" || cfg.LinuxStorage.KeyPath == "" || cfg.LinuxStorage.DatabasePath == "" {
			return errInspectionUnavailable
		}
		for i, value := range []string{cfg.Principals.Broker, cfg.Principals.Controller, cfg.Principals.Worker} {
			id, err := strconv.ParseUint(value, 10, 31)
			if err != nil || id == 0 || strconv.FormatUint(id, 10) != value {
				return errInspectionUnavailable
			}
			switch i {
			case 0:
				cfg.LinuxStorage.BrokerUID = int(id)
			case 1:
				cfg.LinuxStorage.ControllerUID = int(id)
			default:
				cfg.LinuxStorage.WorkerUID = int(id)
			}
		}
	} else if cfg.LinuxStorage != (platform.LinuxStorage{}) || cfg.Endpoint == "" || cfg.ServiceDefinition == "" || cfg.HelperPath == "" {
		return errInspectionUnavailable
	}
	report, err := inspect(cfg)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	diagnostic := platformDiagnostic{Platform: runtime.GOOS, PrincipalsVerified: report.PrincipalsVerified,
		ServiceVerified: report.ServiceVerified, EndpointVerified: report.EndpointVerified,
		NativeWorkerReady: false, Blocker: "native_worker_host_conformance_not_verified"}
	if errors.Is(err, platform.ErrInvalid) {
		diagnostic.Blocker = "invalid_os_principal_or_service_configuration"
	} else if errors.Is(err, platform.ErrUnsupported) {
		diagnostic.Blocker = "native_platform_not_supported"
	} else if err != nil && !errors.Is(err, platform.ErrUnprovisioned) {
		diagnostic.Blocker = "os_evidence_not_observable"
	}
	if e := json.NewEncoder(out).Encode(diagnostic); e != nil {
		return e
	}
	// Even three read-only affirmative fields do not prove hostile workers
	// cannot read the protected key or impersonate a broker after restart.
	return errInspectionUnavailable
}
