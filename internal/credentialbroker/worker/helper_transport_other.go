//go:build !linux

package worker

import (
	"context"
	"net"
)

type HelperProbeRequest struct {
	Version int
	Lease   RootLease
	Grant   SignedWorkerGrant
}

type HelperProbeResponse struct {
	Version       int
	Verified      bool
	Nonce         string
	RequestDigest string
}

type LinuxHelperServer struct{}

func (s *LinuxHelperServer) ListenAndServe(context.Context, string) error { return ErrUnsupported }

func NewLinuxHelperListener(string, uint32) (*net.UnixListener, error) { return nil, ErrUnsupported }
func (s *LinuxHelperServer) ServeListener(context.Context, *net.UnixListener, string) error {
	return ErrUnsupported
}
func VerifyViaLinuxHelper(context.Context, string, uint32, HelperProbeRequest) error {
	return ErrUnsupported
}
