package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"

	"go.mewis.me/codemcp/internal/credentialbroker/windowsipc"
)

var errInvalidInvocation = errors.New("windowsbroker: invalid operator configuration or mode")
var errOperationDenied = errors.New("windowsbroker: protected operation denied")

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	if err := run(ctx, os.Args[1:], os.Stdout); err != nil {
		_, _ = fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, out io.Writer) error {
	if ctx == nil || out == nil || ctx.Err() != nil {
		return errInvalidInvocation
	}
	fs := flag.NewFlagSet("windowsbroker", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	serve := fs.Bool("serve", false, "serve an already-provisioned Windows SCM service")
	inspect := fs.Bool("inspect", false, "send the single authorized scoped inspection operation")
	keyFile := fs.String("key-file", "", "path to a separately provisioned 32-byte ACL-pinned HMAC file")
	cfg := windowsipc.Config{}
	fs.StringVar(&cfg.ServiceName, "service-name", "", "preprovisioned own-process Windows service name")
	fs.StringVar(&cfg.PipeName, "pipe-name", "", "local named-pipe endpoint")
	fs.StringVar(&cfg.BrokerSID, "broker-sid", "", "actual broker account SID")
	fs.StringVar(&cfg.BrokerImageSHA256, "broker-image-sha256", "", "pinned SHA-256 of the installed broker executable")
	fs.StringVar(&cfg.ControllerSID, "controller-sid", "", "controller account SID")
	fs.StringVar(&cfg.WorkerSID, "worker-sid", "", "denied worker account SID")
	fs.StringVar(&cfg.JournalDir, "journal-dir", "", "preprovisioned broker-only durable replay directory")
	fs.StringVar(&cfg.Scope.Domain, "scope-domain", "", "pinned inspection domain")
	fs.StringVar(&cfg.Scope.Account, "scope-account", "", "pinned inspection account")
	fs.StringVar(&cfg.Scope.Name, "scope-name", "", "pinned inspection subject")
	if fs.Parse(args) != nil || fs.NArg() != 0 || *serve == *inspect || *keyFile == "" || cfg.ServiceName == "" || cfg.PipeName == "" ||
		cfg.BrokerSID == "" || len(cfg.BrokerImageSHA256) != 64 || strings.Trim(cfg.BrokerImageSHA256, "0123456789abcdef") != "" ||
		cfg.ControllerSID == "" || cfg.WorkerSID == "" || cfg.Scope.Domain == "" || cfg.Scope.Account == "" || cfg.Scope.Name == "" || (*serve && cfg.JournalDir == "") || (*inspect && cfg.JournalDir != "") {
		return errInvalidInvocation
	}
	key, err := windowsipc.LoadKey(cfg, *keyFile)
	if err != nil {
		if errors.Is(err, windowsipc.ErrUnsupported) {
			return windowsipc.ErrUnsupported
		}
		return errOperationDenied
	}
	defer clear(key)
	cfg.Key = key
	if *serve {
		if runService(ctx, cfg) != nil {
			return errOperationDenied
		}
		return nil
	}
	request, err := windowsipc.NewRequest(cfg, windowsipc.InspectOperation)
	if err != nil {
		return errOperationDenied
	}
	receipt, err := windowsipc.Call(ctx, cfg, request)
	if err != nil || receipt.State != "ACKNOWLEDGED" {
		return errOperationDenied
	}
	_, err = fmt.Fprintln(out, "ACKNOWLEDGED; NATIVE_NOT_READY")
	return err
}
