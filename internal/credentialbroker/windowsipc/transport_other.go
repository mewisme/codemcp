//go:build !windows

package windowsipc

import "context"

type Server struct{}

func NewServer(Config) (*Server, error)                               { return nil, ErrUnsupported }
func NewWorkerServer(Config, WorkerOperationHandler) (*Server, error) { return nil, ErrUnsupported }
func (*Server) Serve(context.Context) error                           { return ErrUnsupported }
func Call(context.Context, Config, Request) (Receipt, error)          { return Receipt{}, ErrUnsupported }
func CallWorker(context.Context, Config, WorkerRequest) (Receipt, error) {
	return Receipt{}, ErrUnsupported
}
