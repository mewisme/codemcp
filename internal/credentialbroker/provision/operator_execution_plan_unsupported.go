//go:build !linux

package provision

func buildLinuxOperatorProvisioningPlan(OperatorPreviewRequest) (LinuxProvisioningPlan, error) {
	return LinuxProvisioningPlan{}, ErrUnsupported
}
