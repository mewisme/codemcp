package winprovision

import (
	"strings"

	"go.mewis.me/codemcp/internal/credentialbroker/windowsipc"
)

func validateServicePolicies(broker, helper windowsipc.ServicePolicy, brokerSID, helperSID string) error {
	if broker.Validate() != nil || helper.Validate() != nil ||
		broker.ServiceName != windowsipc.BrokerServiceName || helper.ServiceName != windowsipc.WorkerHelperServiceName ||
		!separateVirtualServiceSIDs(brokerSID, helperSID) || broker.BrokerSID != brokerSID ||
		helper.BrokerSID != helperSID || helper.ControllerSID != brokerSID || broker.WorkerSID != helper.WorkerSID ||
		broker.WorkerSID == helperSID || broker.ControllerSID == helperSID || strings.EqualFold(broker.PipeName, helper.PipeName) ||
		broker.BrokerImageSHA256 == helper.BrokerImageSHA256 {
		return ErrUnsafe
	}
	return nil
}
