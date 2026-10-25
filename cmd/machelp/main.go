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
		fmt.Fprintln(os.Stderr, "mac helper accepts no arguments")
		os.Exit(2)
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := macipc.ServeInstalled(ctx); err != nil && !errors.Is(err, context.Canceled) {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
