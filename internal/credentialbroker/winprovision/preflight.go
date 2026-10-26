package winprovision

import "context"

type Inspection struct {
	Resource Resource
	State    Observation
	Error    string
}

type PreflightReport struct {
	ProposalDigest string
	Ready          bool
	Observations   []Inspection
	Changes        []Change
}

func Preflight(ctx context.Context, p Proposal, backend Backend) (PreflightReport, error) {
	var report PreflightReport
	resources, err := p.resources()
	if err != nil || backend == nil {
		return report, ErrUnsafe
	}
	report.ProposalDigest, err = Digest(p)
	if err != nil {
		return report, err
	}
	observed := make([]Observation, len(resources))
	for i, resource := range resources {
		if err := ctx.Err(); err != nil {
			return report, err
		}
		state, err := backend.Inspect(ctx, resource)
		observed[i] = state
		inspection := Inspection{Resource: resource, State: state}
		if err != nil {
			inspection.Error = err.Error()
		}
		report.Observations = append(report.Observations, inspection)
	}
	for _, inspection := range report.Observations {
		if inspection.Error != "" {
			return report, nil
		}
	}
	changes, err := candidate(p, resources, observed)
	if err != nil {
		report.Observations = append(report.Observations, Inspection{Error: err.Error()})
		return report, nil
	}
	report.Ready = true
	report.Changes = changes
	return report, nil
}
