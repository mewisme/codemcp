package desktoptransport

import (
	"errors"
	"sort"
	"strings"
	"sync"
	"time"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
	"go.mewis.me/codemcp/internal/sequence"
)

const agentSurfaceEventHistorySize = 256

type AgentSurfaceOwner string

const (
	AgentSurfaceOwnerLauncherPrimary AgentSurfaceOwner = "launcher_primary"
	AgentSurfaceOwnerManagedAgent    AgentSurfaceOwner = "managed_agent"
	AgentSurfaceOwnerDebugSession    AgentSurfaceOwner = "debug_session"
)

type AgentSurfaceState string

const (
	AgentSurfaceAcquired AgentSurfaceState = "acquired"
	AgentSurfaceReleased AgentSurfaceState = "released"
	AgentSurfaceFailed   AgentSurfaceState = "failed"
)

type AgentSurface struct {
	SurfaceID   desktopprotocol.SurfaceID `json:"surface_id"`
	Owner       AgentSurfaceOwner         `json:"owner"`
	AgentID     managedagent.ID           `json:"agent_id,omitempty"`
	WorkspaceID string                    `json:"workspace_id,omitempty"`
	State       AgentSurfaceState         `json:"state"`
	FailureCode string                    `json:"failure_code,omitempty"`
	UpdatedAt   time.Time                 `json:"updated_at"`
}

type AgentSurfaceEvent struct {
	Sequence uint64       `json:"sequence"`
	Surface  AgentSurface `json:"surface"`
}

type AgentSurfaceSnapshot struct {
	LatestSequence  uint64              `json:"latest_sequence"`
	OldestSequence  uint64              `json:"oldest_sequence,omitempty"`
	HistoryComplete bool                `json:"history_complete"`
	Surfaces        []AgentSurface      `json:"surfaces"`
	Events          []AgentSurfaceEvent `json:"events,omitempty"`
}

type AgentSurfaceRegistry struct {
	mu       sync.Mutex
	surfaces map[desktopprotocol.SurfaceID]AgentSurface
	events   *sequence.Stream[AgentSurfaceEvent]
}

func NewAgentSurfaceRegistry() *AgentSurfaceRegistry {
	return &AgentSurfaceRegistry{
		surfaces: map[desktopprotocol.SurfaceID]AgentSurface{},
		events: sequence.New[AgentSurfaceEvent](agentSurfaceEventHistorySize, 64, func(event *AgentSurfaceEvent, value uint64) {
			event.Sequence = value
		}),
	}
}

func (registry *AgentSurfaceRegistry) AcquirePrimary(surfaceID desktopprotocol.SurfaceID) (AgentSurface, error) {
	return registry.acquire(AgentSurface{SurfaceID: surfaceID, Owner: AgentSurfaceOwnerLauncherPrimary})
}

func (registry *AgentSurfaceRegistry) AcquireAgent(surfaceID desktopprotocol.SurfaceID, agent managedagent.Snapshot) (AgentSurface, error) {
	if err := managedagent.ValidateID(agent.ID); err != nil {
		return AgentSurface{}, err
	}
	if strings.TrimSpace(agent.WorkspaceID) == "" {
		return AgentSurface{}, errors.New("agent surface workspace_id is required")
	}
	return registry.acquire(AgentSurface{SurfaceID: surfaceID, Owner: AgentSurfaceOwnerManagedAgent, AgentID: agent.ID, WorkspaceID: agent.WorkspaceID})
}

func (registry *AgentSurfaceRegistry) AcquireDebug(surfaceID desktopprotocol.SurfaceID, workspaceID string) (AgentSurface, error) {
	workspaceID = strings.TrimSpace(workspaceID)
	if workspaceID == "" {
		return AgentSurface{}, errors.New("debug surface workspace is required")
	}
	return registry.acquire(AgentSurface{SurfaceID: surfaceID, Owner: AgentSurfaceOwnerDebugSession, WorkspaceID: workspaceID})
}

func (registry *AgentSurfaceRegistry) acquire(surface AgentSurface) (AgentSurface, error) {
	if registry == nil || registry.events == nil {
		return AgentSurface{}, errors.New("agent surface registry is unavailable")
	}
	if err := surface.SurfaceID.Validate(); err != nil {
		return AgentSurface{}, err
	}
	registry.mu.Lock()
	defer registry.mu.Unlock()
	if _, exists := registry.surfaces[surface.SurfaceID]; exists {
		return AgentSurface{}, errors.New("agent surface is already acquired")
	}
	surface.State = AgentSurfaceAcquired
	surface.UpdatedAt = time.Now().UTC()
	registry.surfaces[surface.SurfaceID] = surface
	registry.events.Publish(AgentSurfaceEvent{Surface: surface})
	return surface, nil
}

func (registry *AgentSurfaceRegistry) Release(surfaceID desktopprotocol.SurfaceID) (AgentSurface, error) {
	return registry.finish(surfaceID, AgentSurfaceReleased, "")
}

func (registry *AgentSurfaceRegistry) Fail(surfaceID desktopprotocol.SurfaceID, code string) (AgentSurface, error) {
	code = strings.TrimSpace(code)
	if code == "" || len(code) > 128 {
		return AgentSurface{}, errors.New("agent surface failure code is invalid")
	}
	return registry.finish(surfaceID, AgentSurfaceFailed, code)
}

func (registry *AgentSurfaceRegistry) finish(surfaceID desktopprotocol.SurfaceID, state AgentSurfaceState, code string) (AgentSurface, error) {
	if registry == nil || registry.events == nil {
		return AgentSurface{}, errors.New("agent surface registry is unavailable")
	}
	if err := surfaceID.Validate(); err != nil {
		return AgentSurface{}, err
	}
	registry.mu.Lock()
	defer registry.mu.Unlock()
	surface, exists := registry.surfaces[surfaceID]
	if !exists {
		return AgentSurface{}, errors.New("agent surface is not acquired")
	}
	delete(registry.surfaces, surfaceID)
	surface.State = state
	surface.FailureCode = code
	surface.UpdatedAt = time.Now().UTC()
	registry.events.Publish(AgentSurfaceEvent{Surface: surface})
	return surface, nil
}

func (registry *AgentSurfaceRegistry) SubscribeSnapshot(workspaceID string, recentLimit int) (*sequence.Subscription[AgentSurfaceEvent], AgentSurfaceSnapshot) {
	if registry == nil || registry.events == nil {
		var stream *sequence.Stream[AgentSurfaceEvent]
		sub, _ := stream.Subscribe(nil, recentLimit)
		return sub, AgentSurfaceSnapshot{HistoryComplete: true}
	}
	workspaceID = strings.TrimSpace(workspaceID)
	filter := func(event AgentSurfaceEvent) bool {
		return workspaceID == "" || event.Surface.WorkspaceID == workspaceID
	}
	registry.mu.Lock()
	defer registry.mu.Unlock()
	recent := registry.events.Recent(agentSurfaceEventHistorySize)
	sub, snapshot := registry.events.Subscribe(filter, recentLimit)
	surfaces := make([]AgentSurface, 0, len(registry.surfaces))
	for _, surface := range registry.surfaces {
		if workspaceID == "" || surface.WorkspaceID == workspaceID {
			surfaces = append(surfaces, surface)
		}
	}
	sort.Slice(surfaces, func(i, j int) bool { return surfaces[i].SurfaceID < surfaces[j].SurfaceID })
	oldest := uint64(0)
	if len(recent) > 0 {
		oldest = recent[0].Sequence
	}
	return sub, AgentSurfaceSnapshot{
		LatestSequence:  snapshot.LatestSequence,
		OldestSequence:  oldest,
		HistoryComplete: len(recent) < agentSurfaceEventHistorySize,
		Surfaces:        surfaces,
		Events:          snapshot.Events,
	}
}

func (registry *AgentSurfaceRegistry) LatestSequence() uint64 {
	if registry == nil || registry.events == nil {
		return 0
	}
	return registry.events.LatestSequence()
}

func (registry *AgentSurfaceRegistry) Close() {
	if registry != nil && registry.events != nil {
		registry.events.Close()
	}
}
