//go:build !windows

package windowsipc

func LoadKey(Config, string) ([]byte, error) { return nil, ErrUnsupported }
