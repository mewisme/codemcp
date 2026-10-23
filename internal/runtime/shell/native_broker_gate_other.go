//go:build !linux && !darwin && !windows

package shell

import (
	"go.mewis.me/codemcp/internal/credentialbroker"
)

func validateBrokerWorkerSeparation(_ credentialbroker.Config, _ NativeWorkerPrincipal) error {
	return credentialbroker.ErrUnsupported
}
