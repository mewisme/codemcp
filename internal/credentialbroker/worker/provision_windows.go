//go:build windows

package worker

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"sync"

	"golang.org/x/sys/windows"
)

// OpenWorkerToken transfers a newly owned primary token from independently
// provisioned worker credentials. An asserted SID cannot supply that authority.
type WindowsWorkerTokenSource interface {
	OpenWorkerToken(context.Context, Request) (windows.Token, error)
}

type WindowsResourceProvisioner struct {
	config Config
	tokens WindowsWorkerTokenSource
	mu     sync.Mutex
}

func NewWindowsResourceProvisioner(cfg Config, tokens WindowsWorkerTokenSource) (*WindowsResourceProvisioner, error) {
	if tokens == nil || cfg.LeaseDir == "" {
		return nil, ErrUnprovisioned
	}
	if err := validateConfigPaths(cfg); err != nil {
		return nil, err
	}
	if err := verifyWindowsHelperIdentity(cfg); err != nil {
		return nil, err
	}
	cfg.OperatorConfigRoots = slices.Clone(cfg.OperatorConfigRoots)
	return &WindowsResourceProvisioner{config: cfg, tokens: tokens}, nil
}

func (p *WindowsResourceProvisioner) withLease(ctx context.Context, lease RootLease, operation Operation, fn func(*WindowsAccessVerifier) error) error {
	if p == nil || p.tokens == nil || fn == nil {
		return ErrUnprovisioned
	}
	if ctx == nil {
		return ErrGrant
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return withWindowsOperationLease(ctx, p.config, lease, operation, func(leaseRecord) (err error) {
		token, err := p.tokens.OpenWorkerToken(ctx, lease.Request)
		if token != 0 {
			defer func() { err = errors.Join(err, token.Close()) }()
		}
		if err != nil {
			return errors.Join(ErrUnprovisioned, err)
		}
		if token == 0 {
			return ErrIdentity
		}
		verifier, err := NewWindowsAccessVerifier(p.config, token, lease.Request.WorkerSID)
		if err != nil {
			return err
		}
		defer func() { err = errors.Join(err, verifier.Close()) }()
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := verifyWindowsHelperIdentity(p.config); err != nil {
			return err
		}
		return fn(verifier)
	})
}

func (p *WindowsResourceProvisioner) InspectWorkerAccess(ctx context.Context, lease RootLease, roots []string) (AccessReport, error) {
	var report AccessReport
	err := p.withLease(ctx, lease, OperationVerify, func(verifier *WindowsAccessVerifier) error {
		var err error
		report, err = verifier.InspectWorkerAccess(ctx, lease, roots)
		return err
	})
	if err != nil {
		return AccessReport{}, err
	}
	return report, nil
}

func (p *WindowsResourceProvisioner) ProvisionRoot(ctx context.Context, lease RootLease) error {
	return p.withLease(ctx, lease, OperationProvision, func(verifier *WindowsAccessVerifier) error {
		root, err := openWindowsDirectory(lease.Request.Root, p.config)
		if err != nil {
			return err
		}
		defer root.close()
		if root.file != lease.File || verifyStagingBoundary(p.config) != nil {
			return ErrLease
		}
		sd, err := readWindowsAccessDescriptor(root.handle())
		if err != nil {
			return err
		}
		if windowsDescriptorMatches(sd, p.config.HelperSID, preparedWindowsResourceACL(p.config, lease.Request)) {
			_, err := verifier.InspectWorkerAccess(ctx, lease, p.config.OperatorConfigRoots)
			return err
		}
		controller := windowsDescriptorMatches(sd, p.config.ControllerSID, controllerWindowsResourceACL(p.config, lease.Request))
		sealed := windowsDescriptorMatches(sd, p.config.HelperSID, sealedWindowsResourceACL(p.config, lease.Request))
		if !controller && !sealed {
			return ErrUnsafePath
		}
		parent := root.handles[len(root.handles)-2]
		rights := uint32(workerMetadataRights | windows.FILE_LIST_DIRECTORY | windows.FILE_TRAVERSE | workerAddSubdirectory | windows.WRITE_DAC | windows.WRITE_OWNER)
		handle, err := openWindowsChild(parent, filepath.Base(lease.Request.Root), rights, windows.FILE_OPEN, windows.FILE_DIRECTORY_FILE, nil)
		if err != nil {
			return ErrUnsafePath
		}
		defer windows.CloseHandle(handle)
		id, err := windowsFileIdentity(handle, true)
		if err != nil || id != lease.File {
			return ErrLease
		}
		if controller {
			names, err := windowsWorkerDirectoryNames(ctx, handle)
			if err != nil || len(names) != 0 {
				return ErrUnsafePath
			}
			if err := setWindowsResourceSecurity(ctx, handle, p.config.HelperSID, sealedWindowsResourceACL(p.config, lease.Request)); err != nil {
				return err
			}
		}
		if err := prepareWindowsPrivateDirectories(ctx, p.config, lease, handle); err != nil {
			return err
		}
		if err := setWindowsResourceSecurity(ctx, handle, p.config.HelperSID, preparedWindowsResourceACL(p.config, lease.Request)); err != nil {
			return err
		}
		_, err = verifier.InspectWorkerAccess(ctx, lease, p.config.OperatorConfigRoots)
		return err
	})
}

func sealedWindowsResourceACL(cfg Config, req Request) []windowsACE {
	return []windowsACE{{req.WorkerSID, workerAllFileRights, windows.ACCESS_DENIED_ACE_TYPE},
		{cfg.HelperSID, workerAllFileRights, windows.ACCESS_ALLOWED_ACE_TYPE}, {cfg.BrokerSID, workerMetadataRights, windows.ACCESS_ALLOWED_ACE_TYPE}}
}

func windowsResourceDescriptor(owner string, entries []windowsACE) (*windows.SECURITY_DESCRIPTOR, error) {
	var text strings.Builder
	fmt.Fprintf(&text, "O:%sD:P", owner)
	for _, entry := range entries {
		kind := "A"
		if entry.kind == windows.ACCESS_DENIED_ACE_TYPE {
			kind = "D"
		} else if entry.kind != windows.ACCESS_ALLOWED_ACE_TYPE {
			return nil, ErrIdentity
		}
		fmt.Fprintf(&text, "(%s;;0x%08X;;;%s)", kind, uint32(entry.rights), entry.sid)
	}
	return windows.SecurityDescriptorFromString(text.String())
}

func setWindowsResourceSecurity(ctx context.Context, handle windows.Handle, owner string, entries []windowsACE) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	sd, err := windowsResourceDescriptor(owner, entries)
	if err != nil {
		return err
	}
	sid, _, err := sd.Owner()
	if err != nil {
		return err
	}
	acl, _, err := sd.DACL()
	if err != nil {
		return err
	}
	if err := windows.SetSecurityInfo(handle, windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		sid, nil, acl, nil); err != nil {
		return errors.Join(ErrUnsafePath, err)
	}
	actual, err := readWindowsAccessDescriptor(handle)
	if err != nil || !windowsDescriptorMatches(actual, owner, entries) {
		return ErrUnsafePath
	}
	return ctx.Err()
}

func prepareWindowsPrivateDirectories(ctx context.Context, cfg Config, lease RootLease, root windows.Handle) error {
	dirs := map[string]windows.Handle{lease.Request.Root: root}
	defer func() {
		for path, handle := range dirs {
			if path != lease.Request.Root {
				windows.CloseHandle(handle)
			}
		}
	}()
	entries := preparedWindowsResourceACL(cfg, lease.Request)
	sd, err := windowsResourceDescriptor(cfg.HelperSID, entries)
	if err != nil {
		return err
	}
	paths := expectedDirectories(lease.Request.Root)
	for _, path := range paths[1:] {
		if err := ctx.Err(); err != nil {
			return err
		}
		parent, ok := dirs[filepath.Dir(path)]
		if !ok {
			return ErrUnsafePath
		}
		rights := uint32(workerMetadataRights | windows.FILE_LIST_DIRECTORY | windows.FILE_TRAVERSE | workerAddSubdirectory)
		handle, err := openWindowsChild(parent, filepath.Base(path), rights, windows.FILE_CREATE, windows.FILE_DIRECTORY_FILE, sd)
		if errors.Is(err, windows.STATUS_OBJECT_NAME_COLLISION) {
			handle, err = openWindowsChild(parent, filepath.Base(path), rights, windows.FILE_OPEN, windows.FILE_DIRECTORY_FILE, nil)
		}
		if err != nil {
			return ErrUnsafePath
		}
		dirs[path] = handle
		id, err := windowsFileIdentity(handle, true)
		actual, sdErr := readWindowsAccessDescriptor(handle)
		if err != nil || id.Device != lease.File.Device || sdErr != nil || !windowsDescriptorMatches(actual, cfg.HelperSID, entries) {
			return ErrUnsafePath
		}
	}
	for path, handle := range dirs {
		names, err := windowsWorkerDirectoryNames(ctx, handle)
		if err != nil {
			return err
		}
		for _, name := range names {
			if !slices.Contains(paths, filepath.Join(path, name)) {
				return ErrUnsafePath
			}
		}
	}
	return ctx.Err()
}
