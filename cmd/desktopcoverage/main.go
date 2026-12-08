package main

import (
	"bytes"
	"flag"
	"fmt"
	"os"

	"go.mewis.me/codemcp/internal/capability"
)

func main() {
	write := flag.Bool("write", false, "write reviewed coverage snapshot")
	check := flag.Bool("check", false, "fail when the committed snapshot differs from canonical source")
	requireActive := flag.Bool("require-active", false, "require fully certified Desktop activation")
	output := flag.String("output", "internal/capability/desktop_coverage.generated.json", "contract path")
	flag.Parse()
	if *write == *check {
		fmt.Fprintln(os.Stderr, "choose exactly one of -write or -check")
		os.Exit(2)
	}
	data, err := capability.DesktopCoverageJSON()
	if err != nil {
		fail(err)
	}
	report, err := capability.DesktopCoverageSnapshot()
	if err != nil {
		fail(err)
	}
	if err := capability.CheckDesktopCoverageEvidence(".", report); err != nil {
		fail(err)
	}
	if *requireActive || report.DesktopActive {
		if err := capability.CheckDesktopActivationReady(report); err != nil {
			fail(err)
		}
	}
	if *write {
		if err := os.WriteFile(*output, data, 0644); err != nil {
			fail(err)
		}
		return
	}
	prior, err := os.ReadFile(*output)
	if err != nil {
		fail(err)
	}
	if !bytes.Equal(prior, data) {
		fail(fmt.Errorf("desktop coverage drift: review canonical changes and run go run ./cmd/desktopcoverage -write"))
	}
	counts := capability.DesktopCoverageReadinessOf(report)
	fmt.Fprintf(os.Stderr, "Desktop parity: active=%t; live=%d exempt=%d unproven=%d; native gaps=%d; UI gaps=%d; UI deferred=%d\n",
		report.DesktopActive, counts.OperationsLive, counts.OperationsExempt,
		counts.OperationsGap, counts.NativeGap, counts.UIEntryGap, counts.UIEntryDeferred)
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, err)
	os.Exit(1)
}
