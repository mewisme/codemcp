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
		fail(fmt.Errorf("Desktop coverage drift: review canonical changes and run go run ./cmd/desktopcoverage -write"))
	}
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, err)
	os.Exit(1)
}
