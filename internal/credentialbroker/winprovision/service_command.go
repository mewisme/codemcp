package winprovision

import (
	"strings"

	"go.mewis.me/codemcp/internal/credentialbroker/windowsipc"
)

func serviceArguments(r Resource) []string {
	if knownServiceResource(r) && r.Name == windowsipc.BrokerServiceName {
		return []string{"--service-policy=" + windowsipc.ServicePolicyPath}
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
