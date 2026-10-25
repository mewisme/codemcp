//go:build windows

package main

import (
	"context"
	"time"

	"golang.org/x/sys/windows/svc"

	"go.mewis.me/codemcp/internal/credentialbroker/windowsipc"
)

type operatorService struct {
	cfg windowsipc.Config
}

func runService(ctx context.Context, cfg windowsipc.Config) error {
	if ctx.Err() != nil {
		return errOperationDenied
	}
	service, err := svc.IsWindowsService()
	if err != nil || !service {
		return errOperationDenied
	}
	return svc.Run(cfg.ServiceName, &operatorService{cfg: cfg})
}

func (s *operatorService) Execute(_ []string, changes <-chan svc.ChangeRequest, statuses chan<- svc.Status) (bool, uint32) {
	statuses <- svc.Status{State: svc.StartPending}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan error, 1)
	statuses <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	go func() {
		var server *windowsipc.Server
		var err error
		deadline := time.Now().Add(2 * time.Second)
		for ctx.Err() == nil {
			server, err = windowsipc.NewServer(s.cfg)
			if err == nil || !time.Now().Before(deadline) {
				break
			}
			select {
			case <-ctx.Done():
			case <-time.After(25 * time.Millisecond):
			}
		}
		if err == nil && ctx.Err() == nil {
			err = server.Serve(ctx)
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
