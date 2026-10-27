//go:build linux

package worker

import (
	"context"
	"errors"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

type LinuxController struct {
	config         credentialbroker.Config
	group          uint32
	keyPath        string
	verifyIdentity func(int, uint32, int) error
	readKey        func(string, int) ([]byte, error)
	invoke         func(context.Context, credentialbroker.Config, Operation, Request, ...SignedWorkerGrant) error
}

func NewLinuxController(cfg credentialbroker.Config, controllerGID uint32, keyPath string) (*LinuxController, error) {
	controller := &LinuxController{
		config: cfg, group: controllerGID, keyPath: keyPath,
		verifyIdentity: verifyLinuxControllerIdentity,
		readKey:        credentialbroker.ReadProtectedOperationKey,
		invoke:         CallWorkerOperation,
	}
	if err := controller.validate(); err != nil {
		return nil, err
	}
	return controller, nil
}

func (c *LinuxController) validate() error {
	if c == nil || c.verifyIdentity == nil || c.readKey == nil || c.invoke == nil {
		return ErrUnprovisioned
	}
	cfg := c.config
	if cfg.BrokerUID <= 0 || cfg.ControllerUID <= 0 || cfg.BrokerUID == cfg.ControllerUID ||
		uint64(cfg.BrokerUID) >= uint64(^uint32(0)) || uint64(cfg.ControllerUID) >= uint64(^uint32(0)) ||
		cfg.SocketGID <= 0 || uint64(cfg.SocketGID) >= uint64(^uint32(0)) ||
		c.group == 0 || c.group == ^uint32(0) || c.group == uint32(cfg.SocketGID) {
		return ErrIdentity
	}
	if !canonicalPath(cfg.SocketPath) || cfg.SocketPath == "/" ||
		!canonicalPath(c.keyPath) || c.keyPath == "/" || pathsOverlap(c.keyPath, filepath.Dir(cfg.SocketPath)) {
		return ErrUnsafePath
	}
	return c.verifyIdentity(cfg.ControllerUID, c.group, cfg.SocketGID)
}

func (c *LinuxController) authorizeRequest(ctx context.Context, operation Operation, req Request) error {
	if ctx == nil {
		return ErrGrant
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := c.validate(); err != nil {
		return err
	}
	if operation != OperationProvision && operation != OperationVerify && operation != OperationRelease {
		return ErrGrant
	}
	if req.WorkerUID == 0 || req.WorkerUID == ^uint32(0) || req.WorkerGID == 0 || req.WorkerGID == ^uint32(0) ||
		req.WorkerUID == uint32(c.config.BrokerUID) || req.WorkerUID == uint32(c.config.ControllerUID) ||
		req.WorkerGID == c.group || req.WorkerGID == uint32(c.config.SocketGID) {
		return ErrIdentity
	}
	scope := GrantScope{
		Operation: operation, BrokerUID: uint32(c.config.BrokerUID), ControllerUID: uint32(c.config.ControllerUID),
		WorkspaceID: req.WorkspaceID, AttemptID: req.AttemptID, WorkspaceRoot: req.WorkspaceRoot,
		Root: req.Root, WorkerUID: req.WorkerUID, WorkerGID: req.WorkerGID,
	}
	if !validSignedGrantScope(scope) || pathsOverlap(c.keyPath, req.WorkspaceRoot) || pathsOverlap(c.keyPath, req.Root) {
		return ErrUnsafePath
	}
	return nil
}

func (c *LinuxController) Call(ctx context.Context, operation Operation, req Request) error {
	if err := c.authorizeRequest(ctx, operation, req); err != nil {
		return err
	}
	key, err := c.readKey(c.keyPath, c.config.ControllerUID)
	defer clear(key)
	if err != nil {
		return errors.Join(ErrUnprovisioned, err)
	}
	grants, err := SignOperationGrants(operation, c.config, req, key)
	clear(key)
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := c.validate(); err != nil {
		return err
	}
	return c.invoke(ctx, c.config, operation, req, grants...)
}

func verifyLinuxControllerIdentity(controllerUID int, controllerGID uint32, socketGID int) error {
	if controllerUID <= 0 || controllerGID == 0 || socketGID <= 0 ||
		os.Getuid() != controllerUID || os.Geteuid() != controllerUID ||
		os.Getgid() != int(controllerGID) || os.Getegid() != int(controllerGID) {
		return ErrIdentity
	}
	groups, err := os.Getgroups()
	if err != nil {
		return ErrIdentity
	}
	for _, gid := range groups {
		if gid != int(controllerGID) && gid != socketGID {
			return ErrIdentity
		}
	}
	header := unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}
	var caps [2]unix.CapUserData
	if unix.Capget(&header, &caps[0]) != nil {
		return ErrIdentity
	}
	for _, item := range caps {
		if item.Effective != 0 || item.Permitted != 0 || item.Inheritable != 0 {
			return ErrIdentity
		}
	}
	return nil
}
