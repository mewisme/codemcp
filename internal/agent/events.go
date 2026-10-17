package agent

import "go.mewis.me/codemcp/internal/sequence"

const (
	managerEventHistorySize = 256
	managerEventBufferSize  = 64
)

type Event struct {
	Sequence uint64   `json:"sequence"`
	Agent    Snapshot `json:"agent"`
}

type EventSubscription = sequence.Subscription[Event]

type EventSnapshot struct {
	LatestSequence  uint64     `json:"latest_sequence"`
	OldestSequence  uint64     `json:"oldest_sequence,omitempty"`
	HistoryComplete bool       `json:"history_complete"`
	Agents          []Snapshot `json:"agents"`
	Events          []Event    `json:"events,omitempty"`
}

func newManagerEventStream() *sequence.Stream[Event] {
	return sequence.New[Event](managerEventHistorySize, managerEventBufferSize, func(event *Event, value uint64) {
		event.Sequence = value
	})
}

func (manager *Manager) SubscribeEventsSnapshot(workspaceID string, recentLimit int) (*EventSubscription, EventSnapshot) {
	if manager == nil || manager.events == nil {
		var stream *sequence.Stream[Event]
		sub, snapshot := stream.Subscribe(nil, recentLimit)
		return sub, EventSnapshot{LatestSequence: snapshot.LatestSequence, HistoryComplete: true}
	}
	filter := func(event Event) bool {
		return workspaceID == "" || event.Agent.WorkspaceID == workspaceID
	}
	manager.mu.Lock()
	defer manager.mu.Unlock()
	manager.pruneTerminalLocked(manager.now())
	recent := manager.events.Recent(managerEventHistorySize)
	sub, snapshot := manager.events.Subscribe(filter, recentLimit)
	agents := make([]Snapshot, 0, len(manager.entries))
	for _, item := range manager.entries {
		if workspaceID == "" || item.record.WorkspaceID == workspaceID {
			agents = append(agents, item.record.Snapshot())
		}
	}
	sortSnapshots(agents)
	oldest := uint64(0)
	if len(recent) > 0 {
		oldest = recent[0].Sequence
	}
	return sub, EventSnapshot{
		LatestSequence:  snapshot.LatestSequence,
		OldestSequence:  oldest,
		HistoryComplete: len(recent) < managerEventHistorySize,
		Agents:          agents,
		Events:          snapshot.Events,
	}
}

func (manager *Manager) LatestEventSequence() uint64 {
	if manager == nil || manager.events == nil {
		return 0
	}
	return manager.events.LatestSequence()
}

func (manager *Manager) AcknowledgeEventOverflow(sub *EventSubscription) {
	if manager != nil && manager.events != nil {
		manager.events.AcknowledgeOverflow(sub)
	}
}

func (manager *Manager) publishAgentLocked(item *entry) {
	if manager == nil || manager.events == nil || item == nil {
		return
	}
	manager.events.Publish(Event{Agent: item.record.Snapshot()})
}
