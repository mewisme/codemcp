//go:build windows

package windowsipc

import (
	"strconv"
	"strings"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

func verifyBrokerService(name string, broker *windows.SID, pid uint32) error {
	if !validToken(name, 96) || broker == nil || pid == 0 || !dedicatedBrokerSID(broker.String()) {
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
	if err != nil || config.ServiceType != windows.SERVICE_WIN32_OWN_PROCESS {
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

func dedicatedBrokerSID(sid string) bool {
	if strings.HasPrefix(sid, "S-1-5-80-") {
		return true
	}
	if !strings.HasPrefix(sid, "S-1-5-21-") {
		return false
	}
	parts := strings.Split(sid, "-")
	if len(parts) != 8 {
		return false
	}
	rid, err := strconv.ParseUint(parts[7], 10, 32)
	return err == nil && rid >= 1000
}
