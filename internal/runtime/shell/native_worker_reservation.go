package shell

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"

	"go.mewis.me/codemcp/internal/configformat"
)

// Reservation and reserver callbacks run under the registry lock and must not reenter it.
type NativeWorkerRootReservation interface {
	Root() string
	Validate(context.Context) error
	Handoff(context.Context) error
	Discard(context.Context) (bool, error)
}

type NativeWorkerRootReserver interface {
	// Keep a stable, comparable launcher instance for the lifetime of an attempt.
	// Return any created reservation with the error so cleanup retains ownership.
	ReserveNativeWorkerRoot(context.Context, NativeWorkerRootScope) (NativeWorkerRootReservation, error)
}

type NativeWorkerRootReservationAuthority interface {
	ReserveNativeWorkerRoot(context.Context, NativeWorkerRootScope, NativeWorkerPrincipal) (NativeWorkerRootReservation, error)
}

type nativeEnvironmentReservation struct {
	scope       NativeWorkerRootScope
	reservation NativeWorkerRootReservation
	failure     error
	launcher    NativeAgentLauncher
}

type nativeReservationEnvironmentKey struct{}

type nativeReservationEnvironment struct {
	identity string
	launcher NativeAgentLauncher
}

func withNativeReservationEnvironment(ctx context.Context, launcher NativeAgentLauncher) context.Context {
	if ctx == nil || agentKey(ctx) == "" {
		return ctx
	}
	if _, supported := launcher.(NativeWorkerRootReserver); !supported {
		return ctx
	}
	return context.WithValue(ctx, nativeReservationEnvironmentKey{}, nativeReservationEnvironment{identity: agentKey(ctx), launcher: launcher})
}

func sameReservationLauncher(first, second NativeAgentLauncher) bool {
	return first != nil && reflect.TypeOf(first).Comparable() && first == second
}

func reservationEnvironmentAllowed(ctx context.Context, key string, reservation nativeEnvironmentReservation) bool {
	if ctx == nil {
		return false
	}
	value, ok := ctx.Value(nativeReservationEnvironmentKey{}).(nativeReservationEnvironment)
	return ok && value.identity == key && sameReservationLauncher(reservation.launcher, value.launcher)
}

func validateNativeReservationScope(scope NativeWorkerRootScope) error {
	if strings.TrimSpace(scope.WorkspaceID) == "" || len(scope.WorkspaceID) > 128 ||
		!filepath.IsAbs(scope.WorkspaceRoot) || filepath.Clean(scope.WorkspaceRoot) != scope.WorkspaceRoot || strings.ContainsRune(scope.WorkspaceRoot, 0) ||
		!filepath.IsAbs(scope.Root) || filepath.Clean(scope.Root) != scope.Root || strings.ContainsRune(scope.Root, 0) || scope.Root == string(filepath.Separator) ||
		pathWithinRoot(scope.Root, scope.WorkspaceRoot) || pathWithinRoot(scope.WorkspaceRoot, scope.Root) {
		return ErrNativeAgentLauncherUnavailable
	}
	protected := []string{configformat.RootPath()}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		protected = append(protected, home)
	}
	for _, path := range protected {
		if pathWithinRoot(scope.Root, path) || pathWithinRoot(path, scope.Root) {
			return ErrNativeAgentLauncherUnavailable
		}
	}
	return nil
}

func reserveNativeEnvironmentRoot(ctx context.Context, scope NativeWorkerRootScope, launcher NativeAgentLauncher) error {
	reserver, ok := launcher.(NativeWorkerRootReserver)
	if !ok {
		return nil
	}
	identity, managed := AgentIdentityFromContext(ctx)
	if !managed || identity != scope.Identity || scope.Root != "" || strings.TrimSpace(scope.WorkspaceID) == "" || len(scope.WorkspaceID) > 128 ||
		!filepath.IsAbs(scope.WorkspaceRoot) || filepath.Clean(scope.WorkspaceRoot) != scope.WorkspaceRoot || strings.ContainsRune(scope.WorkspaceRoot, 0) {
		return ErrNativeAgentLauncherUnavailable
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	key := identity.key()
	agentEnvironmentRoots.Lock()
	defer agentEnvironmentRoots.Unlock()
	if _, closed := agentEnvironmentRoots.closed[key]; closed {
		return ErrAgentResourcesClosed
	}
	if current, ok := agentEnvironmentRoots.reservations[key]; ok {
		if current.scope.WorkspaceID != scope.WorkspaceID || current.scope.WorkspaceRoot != scope.WorkspaceRoot ||
			current.scope.Identity != scope.Identity || current.scope.Root != agentEnvironmentRoots.roots[key] ||
			!sameReservationLauncher(current.launcher, launcher) {
			return ErrNativeAgentLauncherUnavailable
		}
		if current.failure != nil {
			return current.failure
		}
		if err := validateNativeReservationScope(current.scope); err != nil {
			return err
		}
		if agentEnvironmentRoots.native[key] {
			return ctx.Err()
		}
		return current.reservation.Validate(ctx)
	}
	if agentEnvironmentRoots.roots[key] != "" {
		return errors.Join(ErrNativeAgentLauncherUnavailable, errors.New("cannot adopt a populated agent environment as a broker reservation"))
	}
	reservation, err := reserver.ReserveNativeWorkerRoot(ctx, scope)
	if reservation == nil {
		if err != nil {
			return err
		}
		return ErrNativeAgentLauncherUnavailable
	}
	root := reservation.Root()
	scope.Root = root
	if agentEnvironmentRoots.reservations == nil {
		agentEnvironmentRoots.reservations = make(map[string]nativeEnvironmentReservation)
	}
	agentEnvironmentRoots.reservations[key] = nativeEnvironmentReservation{scope: scope, reservation: reservation, failure: err, launcher: launcher}
	agentEnvironmentRoots.roots[key] = root
	if err != nil {
		return err
	}
	if err := validateNativeReservationScope(scope); err != nil {
		return err
	}
	return reservation.Validate(ctx)
}

func handoffNativeEnvironmentRoot(ctx context.Context, request AgentProcessRequest) error {
	agentEnvironmentRoots.Lock()
	defer agentEnvironmentRoots.Unlock()
	current, ok := agentEnvironmentRoots.reservations[request.Identity.key()]
	if !ok {
		return nil
	}
	if !agentEnvironmentRoots.native[request.Identity.key()] || current.scope.Identity != request.Identity ||
		current.scope.Root != request.AgentRoot || current.scope.WorkspaceID != request.WorkspaceID || current.scope.WorkspaceRoot != request.WorkspaceRoot {
		return ErrNativeAgentLauncherUnavailable
	}
	return current.reservation.Handoff(ctx)
}

func discardNativeEnvironmentReservation(ctx context.Context, scope NativeWorkerRootScope) (bool, error) {
	agentEnvironmentRoots.Lock()
	defer agentEnvironmentRoots.Unlock()
	current, ok := agentEnvironmentRoots.reservations[scope.Identity.key()]
	if !ok {
		return false, nil
	}
	if current.scope != scope {
		return false, ErrNativeAgentLauncherUnavailable
	}
	return current.reservation.Discard(ctx)
}
