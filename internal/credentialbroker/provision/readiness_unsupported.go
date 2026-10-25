//go:build !linux

package provision

func verifyReadiness(req ReadinessRequest) (ReadinessReport, error) {
	return ReadinessReport{Operation: req.Operation}, ErrUnsupported
}
