//go:build darwin

package worker

func verifyServiceIdentity(cfg Config) error {
	return verifyUnixServiceIdentity(cfg)
}
