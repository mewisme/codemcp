package platform

import (
	"errors"
	"fmt"
	"strings"
)

var (
	ErrInvalid       = errors.New("credential broker platform: invalid principal or endpoint configuration")
	ErrUnprovisioned = errors.New("credential broker platform: verified native provisioning is absent")
	ErrUnsupported   = errors.New("credential broker platform: native provisioning is not implemented")
)

type Principals struct {
	Broker     string
	Controller string
	Worker     string
}

type Config struct {
	Principals        Principals
	Endpoint          string
	HelperPath        string
	ServiceDefinition string
	LinuxStorage      LinuxStorage
}

type LinuxStorage struct {
	Root          string
	KeyPath       string
	DatabasePath  string
	BrokerUID     int
	ControllerUID int
	WorkerUID     int
}

type Report struct {
	Platform           string
	PrincipalsVerified bool
	ServiceVerified    bool
	EndpointVerified   bool
	WorkerReady        bool
}

func (p Principals) validate() error {
	if strings.TrimSpace(p.Broker) == "" || strings.TrimSpace(p.Controller) == "" || strings.TrimSpace(p.Worker) == "" ||
		p.Broker == p.Controller || p.Broker == p.Worker || p.Controller == p.Worker {
		return fmt.Errorf("%w: three distinct principals required", ErrInvalid)
	}
	return nil
}

// Inspect is read-only: its report never grants execution authority.
func Inspect(cfg Config) (Report, error) { return inspect(cfg) }

// Provision and Revoke require a privileged, independently audited installer.
func Provision(Config) error { return ErrUnsupported }
func Revoke(Config) error    { return ErrUnsupported }
