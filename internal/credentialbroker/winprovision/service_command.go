package winprovision

import (
	"strings"

	"go.mewis.me/codemcp/internal/credentialbroker/windowsipc"
)

func serviceArguments(r Resource) []string {
	if !knownServiceResource(r) {
		return nil
	}
	switch r.Name {
	case windowsipc.BrokerServiceName:
		return []string{"--service-policy=" + windowsipc.ServicePolicyPath}
	case windowsipc.WorkerHelperServiceName:
		return []string{"--service-policy=" + windowsipc.WorkerHelperPolicyPath}
	}
	return nil
}

func serviceCommand(r Resource) string {
	command := `"` + r.Image + `"`
	if args := serviceArguments(r); len(args) > 0 {
		command += " " + strings.Join(args, " ")
	}
	return command
}
