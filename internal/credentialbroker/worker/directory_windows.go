//go:build windows

package worker

import (
	"context"
	"errors"
	"strings"

	"golang.org/x/sys/windows"
)

func windowsWorkerDirectoryNames(ctx context.Context, handle windows.Handle) ([]string, error) {
	var data [16 << 10]byte
	class := uint32(windows.FileIdBothDirectoryRestartInfo)
	names := []string{}
	seen := map[string]bool{}
	for page := 0; page < 128; page++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		clear(data[:])
		err := windows.GetFileInformationByHandleEx(handle, class, &data[0], uint32(len(data)))
		if errors.Is(err, windows.ERROR_NO_MORE_FILES) {
			return names, nil
		}
		if err != nil {
			return nil, ErrUnsafePath
		}
		batch, err := decodeWindowsDirectoryNames(data[:])
		if err != nil {
			return nil, err
		}
		for _, name := range batch {
			if seen[strings.ToLower(name)] {
				return nil, ErrUnsafePath
			}
			seen[strings.ToLower(name)] = true
			if name == "." || name == ".." {
				continue
			}
			if !nativeWorkerName(name) || len(names) == 128 {
				return nil, ErrUnsafePath
			}
			names = append(names, name)
		}
		class = windows.FileIdBothDirectoryInfo
	}
	return nil, ErrUnsafePath
}
