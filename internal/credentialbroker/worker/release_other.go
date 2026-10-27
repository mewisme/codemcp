//go:build !linux && !darwin && !windows

package worker

func inspectReleaseRoot(string, Config, Request) (FileIdentity, FileIdentity, error) {
	return FileIdentity{}, FileIdentity{}, ErrUnsupported
}

func inspectStagingParentIdentity(Config) (FileIdentity, error) {
	return FileIdentity{}, ErrUnsupported
}

func requireReleasedRootAbsent(string, Config, FileIdentity) error { return ErrUnsupported }
