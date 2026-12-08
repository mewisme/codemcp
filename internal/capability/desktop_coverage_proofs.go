package capability

import "sync"

// desktopProof is the reviewed live-coverage evidence for one canonical
// operation. A proof only takes effect while the operation is still a normal
// Desktop gap, so it can never override an exemption or developer gating.
type desktopProof struct {
	ResourceScope string
	Availability  string
	TypedInput    string
	TypedOutput   string
	Preconditions string
	Progress      string
	// Source lists production files separated by "; ".
	Source string
	Tests  []string
	Reason string
}

// desktopOperationProofs merges the per-domain proof tables. Duplicate
// operation IDs are a programming error and panic at init.
var desktopOperationProofs = mergeDesktopProofs(
	desktopProofsLifecycle,
	desktopProofsConfig,
	desktopProofsStreamsResources,
	desktopProofsIntegrationsTunnel,
)

func mergeDesktopProofs(tables ...map[ID]desktopProof) map[ID]desktopProof {
	merged := map[ID]desktopProof{}
	for _, table := range tables {
		for id, proof := range table {
			if _, dup := merged[id]; dup {
				panic("duplicate Desktop proof for operation " + string(id))
			}
			merged[id] = proof
		}
	}
	return merged
}

func applyDesktopProof(row *DesktopCoverageRow) {
	if row.State != DesktopCoverageGap || row.Mode != DesktopModeNormal {
		return
	}
	proof, ok := desktopOperationProofs[row.Operation]
	if !ok {
		return
	}
	row.State = DesktopCoverageLive
	row.ResourceScope = proof.ResourceScope
	row.Availability = proof.Availability
	row.TypedInput = proof.TypedInput
	row.TypedOutput = proof.TypedOutput
	row.Preconditions = proof.Preconditions
	row.Progress = proof.Progress
	row.SourceEvidence = proof.Source
	row.TestEvidence = append([]string(nil), proof.Tests...)
	row.Reason = proof.Reason
}

var (
	desktopRoutesOnce sync.Once
	desktopLiveRoutes map[ID]string
)

// desktopProductAdapterEvidence reports Desktop reachability from the
// certified coverage snapshot, built once per process. Only a required
// contract with a live row and a concrete route is reachable; exempt and gap
// rows never are.
func desktopProductAdapterEvidence(id ID, contract SurfaceContract) ([]string, bool) {
	if contract.State != SurfaceRequired {
		return nil, false
	}
	desktopRoutesOnce.Do(func() {
		desktopLiveRoutes = map[ID]string{}
		report, err := DesktopCoverageSnapshot()
		if err != nil {
			return
		}
		for _, row := range report.Operations {
			if row.State == DesktopCoverageLive && row.Route != "" {
				desktopLiveRoutes[row.Operation] = row.Route
			}
		}
	})
	route, ok := desktopLiveRoutes[id]
	if !ok {
		return nil, false
	}
	return []string{"desktop " + route + " " + string(id)}, true
}
