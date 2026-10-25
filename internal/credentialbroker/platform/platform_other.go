//go:build !linux && !darwin && !windows

package platform

import "runtime"

func inspect(Config) (Report, error) { return Report{Platform: runtime.GOOS}, ErrUnsupported }
