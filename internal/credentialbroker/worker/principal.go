package worker

import (
	"strconv"
	"strings"
)

func canonicalResourceSID(value string, dedicated bool) bool {
	p := strings.Split(value, "-")
	if len(p) < 5 || strings.Join(p[:3], "-") != "S-1-5" {
		return false
	}
	if p[3] == "80" {
		if len(p) != 9 {
			return false
		}
	} else if p[3] == "21" {
		if len(p) != 8 {
			return false
		}
	} else {
		return false
	}
	for _, part := range p[4:] {
		n, err := strconv.ParseUint(part, 10, 32)
		if err != nil || strconv.FormatUint(n, 10) != part {
			return false
		}
	}
	if dedicated && p[3] == "21" {
		rid, _ := strconv.ParseUint(p[len(p)-1], 10, 32)
		if rid < 1000 {
			return false
		}
	}
	return true
}

func sidResourceConfig(cfg Config) bool {
	return cfg.BrokerSID != "" || cfg.ControllerSID != "" || cfg.HelperSID != ""
}

func validSIDConfig(cfg Config) bool {
	return cfg.BrokerUID == 0 && cfg.BrokerGID == 0 && cfg.ControllerUID == 0 && cfg.ControllerGID == 0 &&
		canonicalResourceSID(cfg.BrokerSID, true) && canonicalResourceSID(cfg.ControllerSID, false) && canonicalResourceSID(cfg.HelperSID, true) &&
		cfg.BrokerSID != cfg.ControllerSID && cfg.BrokerSID != cfg.HelperSID && cfg.ControllerSID != cfg.HelperSID
}

func validateResourcePrincipals(cfg Config, req Request) error {
	if sidResourceConfig(cfg) || req.WorkerSID != "" {
		if !validSIDConfig(cfg) || req.WorkerUID != 0 || req.WorkerGID != 0 || !canonicalResourceSID(req.WorkerSID, true) ||
			req.WorkerSID == cfg.BrokerSID || req.WorkerSID == cfg.ControllerSID || req.WorkerSID == cfg.HelperSID {
			return ErrIdentity
		}
		return nil
	}
	if req.WorkerUID == 0 || req.WorkerGID == 0 || req.WorkerUID == cfg.BrokerUID || req.WorkerUID == cfg.ControllerUID ||
		req.WorkerGID == cfg.BrokerGID || req.WorkerGID == cfg.ControllerGID {
		return ErrIdentity
	}
	return nil
}

func requestGrantScope(cfg Config, req Request, operation Operation) GrantScope {
	return GrantScope{Operation: operation, BrokerUID: cfg.BrokerUID, ControllerUID: cfg.ControllerUID,
		BrokerSID: cfg.BrokerSID, ControllerSID: cfg.ControllerSID, HelperSID: cfg.HelperSID, WorkerSID: req.WorkerSID,
		WorkspaceID: req.WorkspaceID, AttemptID: req.AttemptID, WorkspaceRoot: req.WorkspaceRoot, Root: req.Root, WorkerUID: req.WorkerUID, WorkerGID: req.WorkerGID}
}

func validDirectoryPrincipal(cfg Config, req Request, item DirectoryEvidence) bool {
	if sidResourceConfig(cfg) {
		return req.WorkerSID != "" && item.OwnerSID == cfg.HelperSID && item.ACLVerified && item.UID == 0 && item.GID == 0 && item.Mode == 0
	}
	return item.OwnerSID == "" && !item.ACLVerified && item.UID == req.WorkerUID && item.GID == req.WorkerGID && item.Mode == 0700
}
