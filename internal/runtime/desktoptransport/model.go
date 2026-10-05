package desktoptransport

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"time"

	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	"go.mewis.me/codemcp/internal/state"
)

const (
	DiscoveryVersion = 1
	DiscoveryFile    = "endpoints.json"
)

type EndpointKind string

const (
	EndpointUnixSocket EndpointKind = "unix_socket"
	EndpointNamedPipe  EndpointKind = "named_pipe"
	EndpointWSLTCP     EndpointKind = "wsl_tcp"
)

type Endpoint struct {
	Kind     EndpointKind                  `json:"kind"`
	Address  string                        `json:"address"`
	Ready    bool                          `json:"ready"`
	Channels []desktopprotocol.ChannelRole `json:"channels"`
}

type Discovery struct {
	Version    int                       `json:"version"`
	Generation string                    `json:"generation"`
	PID        int                       `json:"pid"`
	Protocol   int                       `json:"protocol_version"`
	RuntimeID  desktopprotocol.RuntimeID `json:"runtime_id"`
	RunID      desktopprotocol.RunID     `json:"run_id"`
	TargetID   desktopprotocol.TargetID  `json:"target_id"`
	Ready      bool                      `json:"ready"`
	Endpoints  []Endpoint                `json:"endpoints"`
	UpdatedAt  time.Time                 `json:"updated_at"`
}

func PathAt(root string) string {
	return filepath.Join(filepath.Clean(root), "state", "desktop", DiscoveryFile)
}

func TargetIDForRuntime(runtimeID desktopprotocol.RuntimeID) (desktopprotocol.TargetID, error) {
	if err := runtimeID.Validate(); err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(runtimeID))
	return desktopprotocol.TargetID(fmt.Sprintf("target_%x", sum[:8])), nil
}

func LoadDiscoveryAt(root string) (Discovery, error) {
	data, err := os.ReadFile(PathAt(root))
	if err != nil {
		return Discovery{}, err
	}
	var value Discovery
	if err := json.Unmarshal(data, &value); err != nil {
		return Discovery{}, fmt.Errorf("decode desktop endpoint discovery: %w", err)
	}
	if err := value.Validate(); err != nil {
		return Discovery{}, err
	}
	return value, nil
}

func (value Discovery) Validate() error {
	if value.Version != DiscoveryVersion {
		return fmt.Errorf("unsupported desktop discovery version %d", value.Version)
	}
	if strings.TrimSpace(value.Generation) == "" {
		return errors.New("desktop discovery generation is required")
	}
	if value.PID <= 0 {
		return errors.New("desktop discovery pid is invalid")
	}
	if value.Protocol != desktopprotocol.Version {
		return fmt.Errorf("unsupported desktop protocol version %d", value.Protocol)
	}
	if err := value.RuntimeID.Validate(); err != nil {
		return err
	}
	if err := value.RunID.Validate(); err != nil {
		return err
	}
	if err := value.TargetID.Validate(); err != nil {
		return err
	}
	if !value.Ready || len(value.Endpoints) == 0 {
		return errors.New("desktop discovery endpoint is not ready")
	}
	for _, endpoint := range value.Endpoints {
		if err := endpoint.Validate(); err != nil {
			return err
		}
	}
	return nil
}

func (endpoint Endpoint) Validate() error {
	if !endpoint.Ready {
		return errors.New("desktop endpoint is not ready")
	}
	if strings.TrimSpace(endpoint.Address) == "" {
		return errors.New("desktop endpoint address is required")
	}
	if len(endpoint.Channels) != 2 ||
		endpoint.Channels[0] != desktopprotocol.ChannelControl ||
		endpoint.Channels[1] != desktopprotocol.ChannelStream {
		return errors.New("desktop endpoint must advertise control and stream channels")
	}
	switch endpoint.Kind {
	case EndpointUnixSocket:
		if !filepath.IsAbs(endpoint.Address) {
			return errors.New("desktop unix socket address must be absolute")
		}
	case EndpointNamedPipe:
		if !strings.HasPrefix(strings.ToLower(endpoint.Address), `\\.\pipe\`) {
			return errors.New("desktop named pipe address is invalid")
		}
	case EndpointWSLTCP:
		host, _, err := net.SplitHostPort(endpoint.Address)
		if err != nil {
			return errors.New("desktop WSL endpoint address is invalid")
		}
		ip := net.ParseIP(strings.Trim(host, "[]"))
		if ip == nil || !ip.IsLoopback() {
			return errors.New("desktop WSL endpoint must be loopback-only")
		}
	default:
		return fmt.Errorf("unsupported desktop endpoint kind %q", endpoint.Kind)
	}
	return nil
}

func writeDiscovery(path string, value Discovery) error {
	if err := value.Validate(); err != nil {
		return err
	}
	data, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	return state.WriteFileAtomic(path, append(data, '\n'), 0600)
}
