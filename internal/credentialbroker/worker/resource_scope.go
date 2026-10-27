package worker

func ValidateResourceRequest(cfg Config, req Request) error {
	if err := validateConfigPaths(cfg); err != nil {
		return err
	}
	return validateRequest(cfg, req)
}

func ResourceGrantScope(cfg Config, lease RootLease, operation Operation) (GrantScope, error) {
	if err := ValidateResourceRequest(cfg, lease.Request); err != nil {
		return GrantScope{}, err
	}
	if operation != OperationProvision && operation != OperationVerify && operation != OperationRelease ||
		lease.File.Device == 0 || lease.File.Inode == 0 {
		return GrantScope{}, ErrGrant
	}
	r := lease.Request
	return GrantScope{Operation: operation, BrokerUID: cfg.BrokerUID, ControllerUID: cfg.ControllerUID,
		WorkspaceID: r.WorkspaceID, AttemptID: r.AttemptID, WorkspaceRoot: r.WorkspaceRoot,
		Root: r.Root, WorkerUID: r.WorkerUID, WorkerGID: r.WorkerGID}, nil
}

func ValidateResourceAccess(cfg Config, lease RootLease, report AccessReport) error {
	if err := ValidateResourceRequest(cfg, lease.Request); err != nil {
		return err
	}
	return validateAccessReport(cfg, lease, report)
}
