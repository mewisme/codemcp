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
// Using that fd for large mount plans avoids both execve's argv size limit and
// the Bubblewrap argv count ceiling without putting the manifest on disk.
func prepareBubblewrapArguments(args []string, scratch string) ([]string, *os.File, error) {
	const inlineArgumentLimit = 768
	const inlineByteLimit = 64 * 1024
	const maximumArgumentBytes = 8 * 1024 * 1024
	const maximumArguments = 32768
	bytes := 0
	for _, argument := range args {
		if strings.IndexByte(argument, 0) >= 0 {
			return nil, nil, errors.New("invalid NUL byte in Bubblewrap argument")
		}
		bytes += len(argument) + 1
		if bytes > maximumArgumentBytes {
			return nil, nil, errors.New("Bubblewrap argument manifest exceeds byte budget")
		}
	}
	if len(args) > maximumArguments {
		return nil, nil, errors.New("Bubblewrap argument manifest exceeds count budget")
	}
	if len(args) <= inlineArgumentLimit && bytes <= inlineByteLimit {
		return args, nil, nil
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
	for _, argument := range args {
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
	return []string{"--args", "3"}, f, nil
}
