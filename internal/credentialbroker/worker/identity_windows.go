//go:build windows

package worker

import "golang.org/x/sys/windows"

func verifyServiceIdentity(cfg Config) error {
	if !validSIDConfig(cfg) {
		return ErrIdentity
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil || user == nil || user.User.Sid == nil || user.User.Sid.String() != cfg.BrokerSID {
		return ErrIdentity
	}
	return nil
}

func inspectRoot(string, Config, uint32, uint32) (FileIdentity, error) {
	return FileIdentity{}, ErrIdentity
}
