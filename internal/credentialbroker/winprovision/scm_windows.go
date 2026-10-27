//go:build windows

package winprovision

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"

	"go.mewis.me/codemcp/internal/credentialbroker/windowsipc"
)

func allowedService(r Resource) bool {
	return knownServiceResource(r)
}

func serviceDescriptor(r Resource) (*windows.SID, *windows.ACL, error) {
	sd, err := windows.SecurityDescriptorFromString("O:SYD:P(A;;GA;;;SY)(A;;GA;;;BA)")
	if r.Name == windowsipc.BrokerServiceName || r.Name == windowsipc.WorkerHelperServiceName {
		policy, _, policyErr := windowsipc.ReadServicePolicy()
		if r.Name == windowsipc.WorkerHelperServiceName {
			policy, _, policyErr = windowsipc.ReadWorkerHelperPolicy()
		}
		if policyErr != nil {
			return nil, nil, ErrUnsafe
		}
		sd, err = windowsipc.BrokerServiceDescriptor(policy.BrokerSID, policy.ControllerSID)
	}
	if err != nil {
		return nil, nil, ErrUnsafe
	}
	owner, _, err := sd.Owner()
	if err != nil || owner == nil {
		return nil, nil, ErrUnsafe
	}
	dacl, _, err := sd.DACL()
	_, valid := serviceSecurityForResource(r, sd)
	if err != nil || dacl == nil || !valid {
		return nil, nil, ErrUnsafe
	}
	return owner, dacl, nil
}

func authorizedNativeService(ctx context.Context, r Resource, action string) error {
	if ctx == nil {
		return ErrDenied
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if r.Kind != Service {
		return ErrUnsupported
	}
	if !allowedService(r) || !permitNativeMutation(ctx, r, action) {
		return ErrDenied
	}
	if _, err := (NativeOperator{}).ElevatedOperator(ctx); err != nil {
		return ErrDenied
	}
	if err := verifyServiceImage(r); err != nil {
		return err
	}
	return nil
}

func createNativeService(ctx context.Context, r Resource) error {
	if err := authorizedNativeService(ctx, r, "create"); err != nil {
		return err
	}
	current, err := inspectService(r)
	if err != nil || current.Exists || !current.SafeAncestors || !current.ImageVerified {
		return ErrUnsafe
	}
	owner, dacl, err := serviceDescriptor(r)
	if err != nil {
		return err
	}
	var random [32]byte
	if _, err := rand.Read(random[:]); err != nil {
		return err
	}
	token := hex.EncodeToString(random[:])
	if err := prepareNativeServiceOwnership(ctx, r, token); err != nil {
		return err
	}
	m, err := mgr.Connect()
	if err != nil {
		return err
	}
	defer m.Disconnect()
	if err := ctx.Err(); err != nil {
		return err
	}
	s, err := m.CreateService(r.Name, r.Image, mgr.Config{
		ServiceType:      windows.SERVICE_WIN32_OWN_PROCESS,
		StartType:        mgr.StartDisabled,
		ErrorControl:     mgr.ErrorNormal,
		ServiceStartName: r.Account,
		SidType:          windows.SERVICE_SID_TYPE_UNRESTRICTED,
		Description:      serviceOwnershipPrefix + token,
	}, serviceArguments(r)...)
	if err != nil {
		return err
	}
	defer s.Close()
	securityInformation := windows.SECURITY_INFORMATION(windows.OWNER_SECURITY_INFORMATION | windows.DACL_SECURITY_INFORMATION | windows.PROTECTED_DACL_SECURITY_INFORMATION)
	if err := windows.SetSecurityInfo(s.Handle, windows.SE_SERVICE, securityInformation, owner, nil, dacl, nil); err != nil {
		return errors.Join(ErrUnsafe, err, s.Delete())
	}
	checked, err := inspectService(r)
	if err != nil || !checked.Exists || !checked.Managed || checked.Ownership != token || !checked.OwnerVerified ||
		!checked.DescriptorVerified || !checked.IdentityVerified || !checked.ImageVerified || !checked.PolicyMatched || !checked.Stopped {
		return errors.Join(ErrUnsafe, err, s.Delete())
	}
	permit, _ := ctx.Value(nativePermitKey{}).(*nativePermit)
	if !permit.bindCreated(r, token) {
		return errors.Join(ErrUnsafe, s.Delete())
	}
	return nil
}

func changeServicePolicy(s *mgr.Service, start, sid uint32) error {
	if start != mgr.StartDisabled && start != mgr.StartManual || sid != windows.SERVICE_SID_TYPE_UNRESTRICTED && sid != windows.SERVICE_SID_TYPE_RESTRICTED {
		return ErrUnsafe
	}
	if err := windows.ChangeServiceConfig(s.Handle, windows.SERVICE_NO_CHANGE, start, windows.SERVICE_NO_CHANGE, nil, nil, nil, nil, nil, nil, nil); err != nil {
		return err
	}
	if err := windows.ChangeServiceConfig2(s.Handle, windows.SERVICE_CONFIG_SERVICE_SID_INFO, (*byte)(unsafe.Pointer(&sid))); err != nil {
		return err
	}
	return nil
}

func verifyOwnedServiceHandle(s *mgr.Service, r Resource, token string) (mgr.Config, error) {
	config, configErr := s.Config()
	status, statusErr := s.Query()
	sd, securityErr := windows.GetSecurityInfo(s.Handle, windows.SE_SERVICE, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	owner, descriptor := serviceSecurityForResource(r, sd)
	if !validOwnershipToken(token) || configErr != nil || statusErr != nil || securityErr != nil || !owner || !descriptor ||
		config.Description != serviceOwnershipPrefix+token || status.State != svc.Stopped ||
		config.ServiceType != windows.SERVICE_WIN32_OWN_PROCESS || !strings.EqualFold(config.ServiceStartName, r.Account) ||
		config.BinaryPathName != serviceCommand(r) {
		return mgr.Config{}, ErrUnsafe
	}
	return config, nil
}

func repairNativeService(ctx context.Context, r Resource, before Observation) error {
	if err := authorizedNativeService(ctx, r, "repair"); err != nil {
		return err
	}
	current, err := inspectService(r)
	if err != nil || !current.Exists || !current.Managed || !current.Stopped || current != before || current.PolicyMatched {
		return ErrUnsafe
	}
	m, err := mgr.Connect()
	if err != nil {
		return err
	}
	defer m.Disconnect()
	s, err := m.OpenService(r.Name)
	if err != nil {
		return err
	}
	defer s.Close()
	permit, _ := ctx.Value(nativePermitKey{}).(*nativePermit)
	expected := permit.ownership(r, false)
	config, err := verifyOwnedServiceHandle(s, r, expected)
	if err != nil || before.Ownership != expected || config.StartType != before.OriginalStartType || config.SidType != before.OriginalSIDType {
		return ErrUnsafe
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := changeServicePolicy(s, mgr.StartDisabled, windows.SERVICE_SID_TYPE_UNRESTRICTED); err != nil {
		return err
	}
	return nil
}

func restoreNativeService(ctx context.Context, r Resource, before Observation) error {
	if err := authorizedNativeService(ctx, r, "restore"); err != nil {
		return err
	}
	current, err := inspectService(r)
	if err != nil || !before.Exists || !before.Managed || !current.Exists || !current.Managed || !current.Stopped || !current.OwnerVerified || !current.DescriptorVerified || !current.IdentityVerified || !current.ImageVerified {
		return ErrUnsafe
	}
	m, err := mgr.Connect()
	if err != nil {
		return err
	}
	defer m.Disconnect()
	s, err := m.OpenService(r.Name)
	if err != nil {
		return err
	}
	defer s.Close()
	permit, _ := ctx.Value(nativePermitKey{}).(*nativePermit)
	expected := permit.ownership(r, false)
	config, err := verifyOwnedServiceHandle(s, r, expected)
	if err != nil || before.Ownership != expected || config.StartType != mgr.StartDisabled || config.SidType != windows.SERVICE_SID_TYPE_UNRESTRICTED {
		return ErrUnsafe
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := changeServicePolicy(s, before.OriginalStartType, before.OriginalSIDType); err != nil {
		return fmt.Errorf("%w: restore service policy: %v", ErrUnsafe, err)
	}
	return nil
}

func removeNativeService(ctx context.Context, r Resource) error {
	if err := authorizedNativeService(ctx, r, "remove"); err != nil {
		return err
	}
	current, err := inspectService(r)
	if err != nil || !current.Exists || !current.SafeAncestors || !current.Stopped || !current.OwnerVerified || !current.DescriptorVerified || !current.IdentityVerified || !current.ImageVerified || !current.PolicyMatched {
		return ErrUnsafe
	}
	permit, _ := ctx.Value(nativePermitKey{}).(*nativePermit)
	expected := permit.ownership(r, ctx.Value(nativeRollbackKey{}) != nil)
	if !current.Managed || expected == "" || current.Ownership != expected {
		return ErrUnsafe
	}
	m, err := mgr.Connect()
	if err != nil {
		return err
	}
	s, err := m.OpenService(r.Name)
	if err != nil {
		m.Disconnect()
		return err
	}
	config, configErr := verifyOwnedServiceHandle(s, r, expected)
	if configErr != nil ||
		config.StartType != mgr.StartDisabled || config.SidType != windows.SERVICE_SID_TYPE_UNRESTRICTED {
		s.Close()
		m.Disconnect()
		return ErrUnsafe
	}
	if err := ctx.Err(); err != nil {
		s.Close()
		m.Disconnect()
		return err
	}
	err = s.Delete()
	closeErr := s.Close()
	disconnectErr := m.Disconnect()
	if err != nil || closeErr != nil || disconnectErr != nil {
		return errors.Join(ErrUnsafe, err, closeErr, disconnectErr)
	}
	current, err = inspectService(r)
	if err != nil || current.Exists {
		return errors.Join(ErrUnsafe, err)
	}
	return retireNativeServiceOwnership(ctx, r, expected)
}
