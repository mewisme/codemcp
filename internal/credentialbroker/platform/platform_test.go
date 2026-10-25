package platform

import (
	"errors"
	"testing"
)

func TestMutationsFailClosed(t *testing.T) {
	for _, f := range []func(Config) error{Provision, Revoke} {
		if !errors.Is(f(Config{}), ErrUnsupported) {
			t.Fatal("native mutation must be unsupported")
		}
	}
}
func TestPrincipalValidation(t *testing.T) {
	for _, p := range []Principals{{}, {Broker: "a", Controller: "a", Worker: "b"}, {Broker: "a", Controller: "b", Worker: "a"}, {Broker: "a", Controller: "b", Worker: "c"}} {
		err := p.validate()
		if (err == nil) != (p.Worker == "c") {
			t.Fatalf("%+v: %v", p, err)
		}
	}
}
