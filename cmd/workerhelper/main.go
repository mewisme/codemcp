package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"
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
	flags := flag.NewFlagSet("workerhelper", flag.ContinueOnError)
	policy := flags.String("policy", "", "root-owned immutable private helper policy file")
	inspect := flags.Bool("inspect", false, "validate operator-installed helper configuration without activating any authority")
	serve := flags.Bool("serve", false, "start the independently provisioned helper for authenticated worker resource operations")
	diagnose := flags.Bool("diagnose", false, "read-only nonsecret helper prerequisites and failure reasons without administrator privileges")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("worker helper accepts no positional arguments")
	}
	if *diagnose {
		if *inspect || *serve || *policy != "" {
			return errors.New("worker helper diagnostics cannot use private policy or service arguments")
		}
		return diagnoseHelper(ctx, os.Stdout)
	}
	if *inspect == *serve || *policy == "" {
		return errors.New("worker helper requires --policy and exactly one of --inspect or --serve")
	}
	return runHelper(ctx, *policy, *serve)
}
