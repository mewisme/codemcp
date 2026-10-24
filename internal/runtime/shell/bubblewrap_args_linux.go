//go:build linux

package shell

import (
	"bufio"
	"errors"
	"fmt"
	"os"
	"strings"
)

// Bubblewrap can read a NUL-delimited argument manifest from an inherited fd.
// Using that fd for large mount plans reduces execve argv pressure without
// putting the manifest on disk. The separate Bubblewrap parsed-option limit
// still applies and is bounded below.
func prepareBubblewrapArguments(args []string, scratch string) ([]string, *os.File, error) {
	const inlineArgumentLimit = 768
	const inlineByteLimit = 64 * 1024
	const maximumArgumentBytes = 8 * 1024 * 1024
	// Bubblewrap enforces a separate 9,000 parsed-argument ceiling even
	// when the options arrive through --args FD. Reserve headroom below it.
	const maximumArguments = 8192
	bytes := 0
	for _, argument := range args {
		if strings.IndexByte(argument, 0) >= 0 {
			return nil, nil, errors.New("invalid NUL byte in Bubblewrap argument")
		}
		bytes += len(argument) + 1
		if bytes > maximumArgumentBytes {
			return nil, nil, errors.New("bubblewrap argument manifest exceeds byte budget")
		}
	}
	if len(args) > maximumArguments {
		return nil, nil, errors.New("bubblewrap argument manifest exceeds count budget")
	}
	if len(args) <= inlineArgumentLimit && bytes <= inlineByteLimit {
		return args, nil, nil
	}
	// Bubblewrap's --args FD parses setup options only. COMMAND [ARGS...]
	// must remain in the main argv; placing them in the manifest causes bwrap
	// to print usage because the top-level parser has no command to execute.
	separator := -1
	for index, argument := range args {
		if argument == "--" {
			separator = index
			break
		}
	}
	if separator < 0 || separator+1 >= len(args) || args[separator+1] == "" {
		return nil, nil, errors.New("bubblewrap argument manifest needs an external command")
	}
	options := args[:separator]
	command := args[separator+1:]
	if len(command) > inlineArgumentLimit || len(command) > maximumArguments {
		return nil, nil, errors.New("bubblewrap command argument count exceeds budget")
	}
	f, err := os.CreateTemp(scratch, ".bwrap-args-")
	if err != nil {
		return nil, nil, fmt.Errorf("create Bubblewrap argument manifest: %w", err)
	}
	if err := os.Remove(f.Name()); err != nil {
		_ = f.Close()
		return nil, nil, fmt.Errorf("unlink Bubblewrap argument manifest: %w", err)
	}
	failure := func(err error) ([]string, *os.File, error) {
		_ = f.Close()
		return nil, nil, err
	}
	writer := bufio.NewWriter(f)
	for _, argument := range options {
		if _, err := writer.WriteString(argument); err != nil {
			return failure(fmt.Errorf("write Bubblewrap argument manifest: %w", err))
		}
		if err := writer.WriteByte(0); err != nil {
			return failure(fmt.Errorf("terminate Bubblewrap argument manifest: %w", err))
		}
	}
	if err := writer.Flush(); err != nil {
		return failure(fmt.Errorf("flush Bubblewrap argument manifest: %w", err))
	}
	if _, err := f.Seek(0, 0); err != nil {
		return failure(fmt.Errorf("rewind Bubblewrap argument manifest: %w", err))
	}
	mainArgs := make([]string, 0, len(command)+3)
	mainArgs = append(mainArgs, "--args", "3", "--")
	mainArgs = append(mainArgs, command...)
	return mainArgs, f, nil
}
