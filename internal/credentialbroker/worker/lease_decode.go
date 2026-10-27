package worker

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"strings"
)

func decodeLeaseJournal(data []byte, cfg Config) (*leaseJournal, error) {
	if err := rejectDuplicateHelperKeys(json.NewDecoder(bytes.NewReader(data)), 0); err != nil {
		return nil, ErrLease
	}
	var journal leaseJournal
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&journal); err != nil {
		return nil, ErrLease
	}
	var extra any
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) ||
		journal.Version != 1 || journal.ConfigID != leaseConfigID(cfg) || journal.Records == nil {
		return nil, ErrLease
	}
	seenSIDRoots := map[string]bool{}
	seenSIDFiles := map[FileIdentity]bool{}
	for root, record := range journal.Records {
		if record.SupervisorID != "" && !lowerHex(record.SupervisorID, 64) {
			return nil, ErrLease
		}
		if root != record.Lease.Request.Root || validateRequest(cfg, record.Lease.Request) != nil ||
			record.Lease.File.Device == 0 || record.Lease.File.Inode == 0 ||
			(record.State != "pending" && record.State != "ready" && record.State != "releasing" && record.State != "released") {
			return nil, ErrLease
		}
		if sidResourceConfig(cfg) && (record.Lease.File.Created == 0 || (record.State == "releasing" || record.State == "released") && record.ReleaseParent.Created == 0) {
			return nil, ErrLease
		}
		if sidResourceConfig(cfg) {
			key := strings.ToLower(root)
			if seenSIDRoots[key] || seenSIDFiles[record.Lease.File] {
				return nil, ErrLease
			}
			seenSIDRoots[key] = true
			seenSIDFiles[record.Lease.File] = true
		}
		if record.State == "releasing" && (record.ReleaseParent.Device == 0 || record.ReleaseParent.Inode == 0) {
			return nil, ErrLease
		}
		if (record.ReleaseParent.Device == 0) != (record.ReleaseParent.Inode == 0) {
			return nil, ErrLease
		}
		if (record.State == "pending" || record.State == "ready") && record.ReleaseParent != (FileIdentity{}) {
			return nil, ErrLease
		}
	}
	return &journal, nil
}
