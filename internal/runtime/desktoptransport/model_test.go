package desktoptransport

import (
	"runtime"
	"testing"

	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

func TestEndpointContractsShareIndependentControlAndStreamChannels(t *testing.T) {
	channels := []desktopprotocol.ChannelRole{desktopprotocol.ChannelControl, desktopprotocol.ChannelStream}
	unixAddress := "/tmp/codemcp-desktop.sock"
	if runtime.GOOS == "windows" {
		unixAddress = `C:\\tmp\\codemcp-desktop.sock`
	}
	for _, endpoint := range []Endpoint{
		{Kind: EndpointUnixSocket, Address: unixAddress, Ready: true, Channels: channels},
		{Kind: EndpointNamedPipe, Address: `\\.\pipe\codemcp-desktop-0123456789abcdef`, Ready: true, Channels: channels},
		{Kind: EndpointWSLTCP, Address: "127.0.0.1:41234", Ready: true, Channels: channels},
	} {
		if err := endpoint.Validate(); err != nil {
			t.Fatalf("%s endpoint invalid: %v", endpoint.Kind, err)
		}
	}
}
