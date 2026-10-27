//go:build !windows

package worker

func inspectControllerResourceRoot(root string, cfg Config, _ Request) (FileIdentity, error) {
	return inspectRoot(root, cfg, cfg.ControllerUID, cfg.ControllerGID)
}
func inspectWorkerResourceRoot(root string, cfg Config, req Request) (FileIdentity, error) {
	return inspectRoot(root, cfg, req.WorkerUID, req.WorkerGID)
}
