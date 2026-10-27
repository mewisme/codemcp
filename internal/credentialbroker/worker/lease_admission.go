package worker

func operationLeaseRecord(journal *leaseJournal, lease RootLease, operation Operation) (leaseRecord, error) {
	if journal == nil {
		return leaseRecord{}, ErrLease
	}
	record, ok := journal.Records[lease.Request.Root]
	if !ok || record.Lease != lease {
		return leaseRecord{}, ErrLease
	}
	allowed := false
	switch operation {
	case OperationProvision:
		allowed = record.State == "pending"
	case OperationVerify:
		allowed = record.State == "pending" || record.State == "ready"
	case OperationLaunch:
		allowed = record.State == "ready" && lowerHex(record.SupervisorID, 64)
	case OperationRelease:
		allowed = record.State == "releasing"
	}
	if !allowed {
		return leaseRecord{}, ErrLease
	}
	return record, nil
}
