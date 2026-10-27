package windowsipc

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strconv"
	"strings"
	"unicode/utf8"
)

const ServicePolicyVersion = 1
const ServicePolicyMaxBytes = 16 << 10
const ServicePolicyPath = `C:\ProgramData\CodeMCP\broker-service.json`
const BrokerServiceName = "CodeMCPCredentialBroker"
const BrokerJournalPath = `C:\ProgramData\CodeMCP\broker\journal`
const BrokerKeyDirectory = `C:\ProgramData\CodeMCP\broker\keys\`
const WorkerHelperPolicyPath = `C:\ProgramData\CodeMCP\worker-helper-service.json`
const WorkerHelperServiceName = "CodeMCPWorkerHelper"
const WorkerHelperJournalPath = `C:\ProgramData\CodeMCP\worker-helper\journal`
const WorkerHelperKeyDirectory = `C:\ProgramData\CodeMCP\worker-helper\keys\`

type ServicePolicy struct {
	Version           int    `json:"version"`
	ServiceName       string `json:"service_name"`
	PipeName          string `json:"pipe_name"`
	BrokerSID         string `json:"broker_sid"`
	ControllerSID     string `json:"controller_sid"`
	WorkerSID         string `json:"worker_sid"`
	BrokerImageSHA256 string `json:"broker_image_sha256"`
	JournalDir        string `json:"journal_dir"`
	KeyFile           string `json:"key_file"`
	Scope             Scope  `json:"scope"`
}

func policySID(value string, dedicated bool) bool {
	parts := strings.Split(value, "-")
	if len(parts) < 5 || strings.Join(parts[:3], "-") != "S-1-5" {
		return false
	}
	if parts[3] == "80" {
		if len(parts) != 9 {
			return false
		}
	} else if parts[3] == "21" {
		if len(parts) != 8 {
			return false
		}
	} else {
		return false
	}
	for _, part := range parts[4:] {
		id, err := strconv.ParseUint(part, 10, 32)
		if err != nil || strconv.FormatUint(id, 10) != part {
			return false
		}
	}
	if dedicated && parts[3] == "21" {
		id, _ := strconv.ParseUint(parts[len(parts)-1], 10, 32)
		if id < 1000 {
			return false
		}
	}
	return true
}

func (p ServicePolicy) Validate() error {
	journal, keys := BrokerJournalPath, BrokerKeyDirectory
	switch p.ServiceName {
	case BrokerServiceName:
	case WorkerHelperServiceName:
		journal, keys = WorkerHelperJournalPath, WorkerHelperKeyDirectory
	default:
		return ErrInvalid
	}
	if p.Version != ServicePolicyVersion ||
		!validHex(p.BrokerImageSHA256, 32) || !validScope(p.Scope) || p.JournalDir != journal ||
		!strings.HasPrefix(p.KeyFile, keys) || !policySID(p.BrokerSID, true) ||
		!policySID(p.ControllerSID, false) || !policySID(p.WorkerSID, true) ||
		p.BrokerSID == p.ControllerSID || p.BrokerSID == p.WorkerSID || p.ControllerSID == p.WorkerSID {
		return ErrInvalid
	}
	key := strings.TrimPrefix(p.KeyFile, keys)
	if key == "" || key == "." || key == ".." || len(key) > 128 || strings.TrimRight(key, " .") != key ||
		strings.ContainsAny(key, `\/:*?"<>|`) {
		return ErrInvalid
	}
	for _, c := range key {
		if c < 32 || c == 127 {
			return ErrInvalid
		}
	}
	if !strings.HasPrefix(p.PipeName, `\\.\pipe\`) {
		return ErrInvalid
	}
	name := strings.TrimPrefix(p.PipeName, `\\.\pipe\`)
	if len(name) == 0 || len(name) > 128 {
		return ErrInvalid
	}
	for _, c := range name {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '-') {
			return ErrInvalid
		}
	}
	return nil
}

func DecodeServicePolicy(data []byte) (ServicePolicy, error) {
	var p ServicePolicy
	if len(data) == 0 || len(data) > ServicePolicyMaxBytes || !utf8.Valid(data) ||
		exactObject(data, "version", "service_name", "pipe_name", "broker_sid", "controller_sid", "worker_sid",
			"broker_image_sha256", "journal_dir", "key_file", "scope") != nil {
		return p, ErrInvalid
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(data, &fields) != nil || exactObject(fields["scope"], "domain", "account", "name") != nil ||
		json.Unmarshal(data, &p) != nil || p.Validate() != nil {
		return ServicePolicy{}, ErrInvalid
	}
	return p, nil
}

func (p ServicePolicy) Config() Config {
	return Config{ServiceName: p.ServiceName, PipeName: p.PipeName, BrokerSID: p.BrokerSID,
		ControllerSID: p.ControllerSID, WorkerSID: p.WorkerSID, BrokerImageSHA256: p.BrokerImageSHA256,
		JournalDir: p.JournalDir, Scope: p.Scope}
}

func ServicePolicyDigest(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}
