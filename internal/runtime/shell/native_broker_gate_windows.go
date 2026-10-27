//go:build windows

package shell

import (
	"errors"
	"fmt"

	"go.mewis.me/codemcp/internal/credentialbroker"
	"go.mewis.me/codemcp/internal/credentialbroker/worker"
	"golang.org/x/sys/windows"
)

func validateBrokerWorkerSeparation(cfg credentialbroker.Config, principal NativeWorkerPrincipal) error {
	if cfg.BrokerSID == "" || cfg.ControllerSID == "" || principal.Token == 0 ||
		principal.UserID != 0 || principal.GroupID != 0 {
		return errors.New("native Windows broker, controller and worker identities must be explicitly provisioned")
	}
	broker, err := windows.StringToSid(cfg.BrokerSID)
	if err != nil {
		return fmt.Errorf("invalid protected broker SID: %w", err)
	}
	controller, err := windows.StringToSid(cfg.ControllerSID)
	if err != nil {
		return fmt.Errorf("invalid trusted controller SID: %w", err)
	}
	if broker.Equals(controller) {
		return errors.New("native Windows broker and controller cannot share an OS SID")
	}
	workerUser, err := windows.Token(principal.Token).GetTokenUser()
	if err != nil {
		return err
	}
	operatorUser, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return err
	}
	if !operatorUser.User.Sid.Equals(controller) || workerUser.User.Sid.Equals(controller) ||
		workerUser.User.Sid.Equals(broker) {
		return errors.New("native Windows worker must use a SID distinct from trusted controller and protected broker")
	}
	if err := worker.ValidateWindowsWorkerToken(windows.Token(principal.Token), workerUser.User.Sid.String(), cfg.ControllerSID, cfg.BrokerSID); err != nil {
		return fmt.Errorf("native Windows broker refused unsafe worker token: %w", err)
	}
	return nil
}
