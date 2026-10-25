//go:build darwin

package worker

func verifyServiceIdentity(cfg Config) error {
	if err := verifyUnixServiceIdentity(cfg); err != nil {
		return err
	}
	return ErrUnsupported
}

func verifyStagingBoundary(Config) error { return ErrUnsupported }

func inspectRoot(string, Config, uint32, uint32) (FileIdentity, error) {
	return FileIdentity{}, ErrUnsupported
}

func inspectRootForRelease(string, Config, Request) (FileIdentity, error) {
	return FileIdentity{}, ErrUnsupported
}

func requireRootAbsent(string, Config) error { return ErrUnsupported }
