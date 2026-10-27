package worker

import "context"

func (s *Service) PrepareWorkerLaunch(ctx context.Context, req LaunchRequest) error {
	if s == nil || s.grants == nil || ctx == nil || ctx.Err() != nil {
		return ErrGrant
	}
	if err := verifyServiceIdentity(s.config); err != nil {
		return err
	}
	scope, err := LaunchGrantScope(s.config, req)
	if err != nil {
		return err
	}
	if _, err := launchGrantForRequest(ctx, scope, req); err != nil {
		return err
	}
	if err := s.grants.AuthorizeWorkerGrant(ctx, scope); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.withLeases(func(journal *leaseJournal, save func() error) error {
		if ctx.Err() != nil {
			return ErrLease
		}
		changed, err := journal.prepareLaunch(req.Lease, req.SupervisorID)
		if err != nil {
			return err
		}
		if changed {
			if err := save(); err != nil {
				return err
			}
		}
		return ctx.Err()
	})
}
