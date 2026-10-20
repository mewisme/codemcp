package application

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/runtime/control"
)

func TestFailedReloadDoesNotOverwriteConcurrentConfigWriter(t *testing.T) {
	root := isolateSettingServiceConfig(t)
	previous, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	next := previous
	next.Telemetry.Enabled = !previous.Telemetry.Enabled
	writer := next
	writer.Integrations.CodeGraph.Enabled = !next.Integrations.CodeGraph.Enabled
	var reloads atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reloads.Add(1)
		if err := config.Save(writer); err != nil {
			t.Errorf("concurrent writer: %v", err)
		}
		http.Error(w, "reload failed", http.StatusInternalServerError)
	}))
	defer server.Close()
	writeRuntimeState(t, root, control.State{
		PID: os.Getpid(), Address: strings.TrimPrefix(server.URL, "http://"), Token: "token", ConfigRoot: root,
	})
	_, reloaded, err := saveConfigMutation(t.Context(), previous, next)
	if reloaded || !errors.Is(err, ErrConfigReconciliationRequired) || errors.Is(err, ErrConfigMutationRolledBack) {
		t.Fatalf("reload result reloaded=%t err=%v", reloaded, err)
	}
	actual, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if reloads.Load() != 1 || !reflect.DeepEqual(actual, writer) {
		t.Fatalf("failed reload overwrote concurrent writer: actual=%+v writer=%+v", actual, writer)
	}
}

func TestFailedReloadPreservesPersistedConfigWithoutConcurrentWriter(t *testing.T) {
	root := isolateSettingServiceConfig(t)
	previous, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	next := previous
	next.Telemetry.Enabled = !previous.Telemetry.Enabled
	next.Agent.MaxParallel++
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "reload failed", http.StatusInternalServerError)
	}))
	defer server.Close()
	writeRuntimeState(t, root, control.State{
		PID: os.Getpid(), Address: strings.TrimPrefix(server.URL, "http://"), Token: "token", ConfigRoot: root,
	})
	_, reloaded, err := saveConfigMutation(t.Context(), previous, next)
	if reloaded || !errors.Is(err, ErrConfigReconciliationRequired) || errors.Is(err, ErrConfigMutationRolledBack) {
		t.Fatalf("reload result reloaded=%t err=%v", reloaded, err)
	}
	actual, err := config.Load()
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(actual, next) {
		t.Fatalf("reload failure discarded persisted settings: actual=%+v next=%+v", actual, next)
	}
}

func TestAmbiguousConfigSaveErrorRequiresReconciliation(t *testing.T) {
	for _, tc := range []struct {
		name string
		save func(context.Context, config.Config, config.Config, func(config.Config) error) (configReloadResult, bool, error)
	}{
		{
			name: "regular mutation",
			save: func(ctx context.Context, before, next config.Config, save func(config.Config) error) (configReloadResult, bool, error) {
				return saveConfigMutation(ctx, before, next, save)
			},
		},
		{
			name: "irreversible mutation",
			save: func(ctx context.Context, _ config.Config, next config.Config, save func(config.Config) error) (configReloadResult, bool, error) {
				return saveConfigMutationWithoutRollback(ctx, next, save)
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			isolateSettingServiceConfig(t)
			previous, err := config.Load()
			if err != nil {
				t.Fatal(err)
			}
			next := previous
			next.Telemetry.Enabled = !previous.Telemetry.Enabled
			writeErr := errors.New("save reported an error after writing")
			_, reloaded, err := tc.save(t.Context(), previous, next, func(cfg config.Config) error {
				if saveErr := config.Save(cfg); saveErr != nil {
					return saveErr
				}
				return writeErr
			})
			if reloaded || !errors.Is(err, writeErr) || !errors.Is(err, ErrConfigReconciliationRequired) {
				t.Fatalf("ambiguous save reloaded=%t err=%v", reloaded, err)
			}
			actual, err := config.Load()
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(actual, next) {
				t.Fatalf("save error discarded persisted config: actual=%+v next=%+v", actual, next)
			}
		})
	}
}
