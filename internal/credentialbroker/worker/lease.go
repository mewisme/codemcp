package worker

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
)

type leaseStore interface {
	withLocked(func(*leaseJournal, func() error) error) error
}

type leaseRecord struct {
	Lease         RootLease    `json:"lease"`
	SupervisorID  string       `json:"supervisor_id,omitempty"`
	State         string       `json:"state"`
	ReleaseParent FileIdentity `json:"release_parent,omitzero"`
}

type leaseJournal struct {
	Version  int                    `json:"version"`
	ConfigID string                 `json:"config_id"`
	Records  map[string]leaseRecord `json:"records"`
}

func leaseConfigID(cfg Config) string {
	data, _ := json.Marshal(cfg)
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func (j *leaseJournal) active(req Request) (RootLease, error) {
	record, ok := j.Records[req.Root]
	if !ok || record.Lease.Request != req ||
		(record.State != "pending" && record.State != "ready") {
		return RootLease{}, ErrLease
	}
	return record.Lease, nil
}

func (j *leaseJournal) reserve(lease RootLease) error {
	if _, exists := j.Records[lease.Request.Root]; exists ||
		lease.File.Device == 0 || lease.File.Inode == 0 {
		return ErrLease
	}
	if lease.Request.WorkerSID != "" {
		if lease.File.Created == 0 {
			return ErrLease
		}
		for root, existing := range j.Records {
			if strings.EqualFold(root, lease.Request.Root) || existing.Lease.File == lease.File {
				return ErrLease
			}
		}
	}
	j.Records[lease.Request.Root] = leaseRecord{Lease: lease, State: "pending"}
	return nil
}

func (j *leaseJournal) ready(root string) {
	record := j.Records[root]
	record.State = "ready"
	j.Records[root] = record
}

func (j *leaseJournal) prepareLaunch(lease RootLease, supervisorID string) (bool, error) {
	record, ok := j.Records[lease.Request.Root]
	if !ok || record.Lease != lease || record.State != "ready" || len(supervisorID) != 64 {
		return false, ErrLease
	}
	for _, ch := range supervisorID {
		if (ch < '0' || ch > '9') && (ch < 'a' || ch > 'f') {
			return false, ErrLease
		}
	}
	if record.SupervisorID != "" && record.SupervisorID != supervisorID {
		return false, ErrLease
	}
	if record.SupervisorID == supervisorID {
		return false, nil
	}
	record.SupervisorID = supervisorID
	j.Records[lease.Request.Root] = record
	return true, nil
}

func (j *leaseJournal) beginRelease(lease RootLease, parent FileIdentity) error {
	record, ok := j.Records[lease.Request.Root]
	if !ok || record.Lease != lease || parent.Device == 0 || parent.Inode == 0 || (record.State != "pending" && record.State != "ready") {
		return ErrLease
	}
	record.State = "releasing"
	record.ReleaseParent = parent
	j.Records[lease.Request.Root] = record
	return nil
}

func (j *leaseJournal) released(root string) {
	record := j.Records[root]
	record.State = "released"
	j.Records[root] = record
}

func matchLeaseFile(lease RootLease, actual FileIdentity) error {
	if lease.File != actual || actual.Inode == 0 || actual.Device == 0 {
		return ErrUnsafePath
	}
	return nil
}
