package tools

import (
	"sync"

	managedagent "go.mewis.me/codemcp/internal/agent"
)

type managedResourceReaper struct {
	mu        sync.Mutex
	seen      map[managedagent.ID]uint64
	cleaned   map[managedagent.ID]uint64
	cleanup   func(managedagent.Snapshot)
	closeOnce sync.Once
	stop      chan struct{}
	done      chan struct{}
}

func newManagedResourceReaper(cleanup func(managedagent.Snapshot)) *managedResourceReaper {
	return &managedResourceReaper{
		seen:    map[managedagent.ID]uint64{},
		cleaned: map[managedagent.ID]uint64{},
		cleanup: cleanup,
		stop:    make(chan struct{}),
		done:    make(chan struct{}),
	}
}

func (r *managedResourceReaper) observe(agent managedagent.Snapshot) {
	if r == nil || agent.ID == "" || agent.AttemptGeneration == 0 {
		return
	}
	r.mu.Lock()
	previous := r.seen[agent.ID]
	if previous > agent.AttemptGeneration {
		r.mu.Unlock()
		return
	}
	if agent.AttemptGeneration > previous {
		r.seen[agent.ID] = agent.AttemptGeneration
	}
	start := r.cleaned[agent.ID] + 1
	end := uint64(0)
	if agent.AttemptGeneration > previous && previous > 0 {
		end = agent.AttemptGeneration - 1
	}
	if agent.State.Terminal() {
		end = agent.AttemptGeneration
	}
	if end < start {
		r.mu.Unlock()
		return
	}
	r.cleaned[agent.ID] = end
	r.mu.Unlock()
	for generation := start; generation <= end; generation++ {
		if r.cleanup != nil {
			snapshot := agent
			snapshot.AttemptGeneration = generation
			r.cleanup(snapshot)
		}
	}
}

func (r *managedResourceReaper) run(agents *managedagent.Manager) {
	if r == nil || agents == nil {
		return
	}
	go func() {
		defer close(r.done)
		subscription, snapshot := agents.SubscribeEventsSnapshot("", 0)
		defer func() { subscription.Close() }()
		for _, agent := range snapshot.Agents {
			r.observe(agent)
		}
		for {
			select {
			case event, ok := <-subscription.Events:
				if !ok {
					return
				}
				r.observe(event.Agent)
			case _, ok := <-subscription.Overflow:
				if !ok {
					return
				}
				next, state := agents.SubscribeEventsSnapshot("", 0)
				subscription.Close()
				subscription = next
				for _, agent := range state.Agents {
					r.observe(agent)
				}
				agents.AcknowledgeEventOverflow(subscription)
			case <-r.stop:
				return
			}
		}
	}()
}

func (r *managedResourceReaper) Stop() {
	if r == nil {
		return
	}
	r.closeOnce.Do(func() { close(r.stop) })
	<-r.done
}
