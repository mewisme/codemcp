package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"go.mewis.me/codemcp/internal/credentialbroker/macipc"
)

func main() {
	if len(os.Args) != 1 {
		fmt.Fprintln(os.Stderr, "mac helper controller accepts no arguments")
		os.Exit(2)
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	cfg, err := macipc.ReadInstalledPolicy()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	reply, err := macipc.Probe(ctx, cfg)
	if errors.Is(err, macipc.ErrNotReady) && reply.State == macipc.StatusNotReady {
		fmt.Println(macipc.StatusNotReady)
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Fprintln(os.Stderr, macipc.ErrNotReady)
	os.Exit(1)
}
