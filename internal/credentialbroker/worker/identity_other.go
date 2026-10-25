//go:build !linux && !windows && !darwin

package worker

func verifyServiceIdentity(Config) error { return ErrUnsupported }

func verifyStagingBoundary(Config) error { return ErrUnsupported }

func inspectRoot(string, Config, uint32, uint32) (FileIdentity, error) {
	return FileIdentity{}, ErrUnsupported
}

func inspectRootForRelease(string, Config, Request) (FileIdentity, error) {
	return FileIdentity{}, ErrUnsupported
}

func requireRootAbsent(string, Config) error { return ErrUnsupported }
