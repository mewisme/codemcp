//go:build windows

package windowsipc

import (
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

func verifyBrokerService(name string, broker *windows.SID, pid uint32) error {
	if !validToken(name, 96) || broker == nil || pid == 0 {
		return ErrDenied
	}
	manager, err := mgr.Connect()
	if err != nil {
		return ErrDenied
	}
	defer manager.Disconnect()
	service, err := manager.OpenService(name)
	if err != nil {
		return ErrDenied
	}
	defer service.Close()
	config, err := service.Config()
	if err != nil {
		return ErrDenied
	}
	account, _, _, err := windows.LookupSID("", config.ServiceStartName)
	if err != nil || account == nil || !account.Equals(broker) {
		return ErrDenied
	}
	status, err := service.Query()
	if err != nil || status.State != svc.Running || status.ProcessId != pid {
		return ErrDenied
	}
	return nil
}
