//go:build windows

package windowsipc

import (
	"context"
	"time"

	"golang.org/x/sys/windows/svc"
)

type operatorService struct {
	ctx context.Context
	cfg Config
}

func RunService(ctx context.Context, cfg Config) error {
	if ctx == nil || ctx.Err() != nil {
		return ErrDenied
	}
	service, err := svc.IsWindowsService()
	if err != nil || !service {
		return ErrDenied
	}
	cfg.Key = append([]byte(nil), cfg.Key...)
	cfg.WorkerGrantKey = append([]byte(nil), cfg.WorkerGrantKey...)
	defer clear(cfg.Key)
	defer clear(cfg.WorkerGrantKey)
	return svc.Run(cfg.ServiceName, &operatorService{ctx: ctx, cfg: cfg})
}

func (s *operatorService) Execute(_ []string, changes <-chan svc.ChangeRequest, statuses chan<- svc.Status) (bool, uint32) {
	statuses <- svc.Status{State: svc.StartPending}
	ctx, cancel := context.WithCancel(s.ctx)
	defer cancel()
	result := make(chan error, 1)
	statuses <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	go func() {
		var server *Server
		var err error
		deadline := time.Now().Add(2 * time.Second)
		for ctx.Err() == nil {
			server, err = NewServer(s.cfg)
			if err == nil || !time.Now().Before(deadline) {
				break
			}
			select {
			case <-ctx.Done():
			case <-time.After(25 * time.Millisecond):
			}
		}
		if err == nil && server != nil {
			if ctx.Err() != nil {
				clear(server.cfg.Key)
				clear(server.cfg.WorkerGrantKey)
			} else {
				err = server.Serve(ctx)
			}
		}
		result <- err
	}()
	for {
		select {
		case request, ok := <-changes:
			if !ok {
				cancel()
				<-result
				statuses <- svc.Status{State: svc.StopPending}
				return false, 1
			}
			switch request.Cmd {
			case svc.Interrogate:
				statuses <- request.CurrentStatus
			case svc.Stop, svc.Shutdown:
				statuses <- svc.Status{State: svc.StopPending}
				cancel()
				if <-result != nil {
					return false, 1
				}
				return false, 0
			}
		case err := <-result:
			statuses <- svc.Status{State: svc.StopPending}
			if err != nil {
				return false, 1
			}
			return false, 0
		}
	}
}
