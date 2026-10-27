//go:build !darwin

package macipc

import (
	"context"
	"go.mewis.me/codemcp/internal/credentialbroker/worker"
	"net"
)

type Server struct{}

func VerifyLaunchdPolicy(context.Context, Config) error        { return ErrUnsupported }
func ReadInstalledPolicy() (Config, error)                     { return Config{}, ErrUnsupported }
func Probe(context.Context, Config) (Response, error)          { return Response{}, ErrUnsupported }
func NewServer(context.Context, Config) (*Server, error)       { return nil, ErrUnsupported }
func (*Server) Serve(context.Context, *net.UnixListener) error { return ErrUnsupported }
func ServeInstalled(context.Context) error                     { return ErrUnsupported }

func CallWorker(context.Context, Config, worker.RootLease, worker.SignedWorkerGrant) (WorkerResponse, error) {
	return WorkerResponse{}, ErrUnsupported
}
