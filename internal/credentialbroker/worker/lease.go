package worker

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
)

type leaseStore interface {
	withLocked(func(*leaseJournal, func() error) error) error
}

type leaseRecord struct {
	Lease RootLease `json:"lease"`
	State string    `json:"state"`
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
	j.Records[lease.Request.Root] = leaseRecord{Lease: lease, State: "pending"}
	return nil
}

func (j *leaseJournal) ready(root string) {
	record := j.Records[root]
	record.State = "ready"
	j.Records[root] = record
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
