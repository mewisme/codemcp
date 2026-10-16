package statussync

import (
	"context"
	"errors"
	"fmt"
	"testing"
)

func TestHubFullPageRetainsScopeRevisionAndImmutableContract(t *testing.T) {
	h, err := NewHub("run_one", HubOptions{TargetLimit: 8})
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	items := []BoundTarget{
		hubTarget("service:alpha", "", true), hubTarget("service:beta", "", false),
		hubTarget("agent:ws_a_job", "ws_a", false), hubTarget("agent:ws_b_job", "ws_b", true),
		hubTarget("workspace:ws_a", "ws_a", true), hubTarget("workspace:ws_b", "ws_b", true),
	}
	if _, _, err := h.Apply(items); err != nil {
		t.Fatal(err)
	}
	scope := hubScope(t, "run_one", "page_operator", "ws_a")
	query := HubQuery{Scope: scope, RunID: "run_one"}
	first, err := h.QueryFullPage(context.Background(), query, "", "", 2)
	if err != nil {
		t.Fatal(err)
	}
	if err := first.Validate(); err != nil || len(first.Targets) != 2 || first.NextPage == "" {
		t.Fatalf("invalid first scoped page: %+v err=%v", first, err)
	}
	seen := map[TargetID]bool{}
	for _, target := range first.Targets {
		seen[target.ID] = true
	}
	page, err := h.QueryFullPage(context.Background(), query, first.NextPage, first.Cursor, 2)
	if err != nil {
		t.Fatal(err)
	}
	if err := page.Validate(); err != nil || page.Cursor != first.Cursor || page.Revision != first.Revision {
		t.Fatalf("revision changed between pages: %+v err=%v", page, err)
	}
	for _, target := range page.Targets {
		if seen[target.ID] || target.ID == "agent:ws_b_job" || target.ID == "workspace:ws_b" {
			t.Fatalf("paged status duplicated or exposed private target: %+v", target)
		}
		seen[target.ID] = true
	}
	if len(seen) != 4 || page.NextPage != "" {
		t.Fatalf("incomplete scoped pagination: %+v seen=%v", page, seen)
	}
	first.Targets[0].Details["active_count"] = 999
	refreshed, err := h.QueryFullPage(context.Background(), query, "", "", 2)
	if err != nil || refreshed.Targets[0].Details["active_count"] != 1 {
		t.Fatalf("paged result aliased private owner state: %+v %v", refreshed, err)
	}
	other := hubScope(t, "run_one", "different_operator", "ws_a")
	if _, err := h.QueryFullPage(context.Background(), HubQuery{Scope: other, RunID: "run_one"}, first.NextPage, first.Cursor, 2); !errors.Is(err, ErrPageSnapshotChanged) {
		t.Fatalf("signed cursor transferred to other principal: %v", err)
	}
	if _, err := h.QueryFullPage(context.Background(), query, first.NextPage, "tampered", 2); !errors.Is(err, ErrPageSnapshotChanged) {
		t.Fatalf("tampered cursor accepted: %v", err)
	}
	if _, err := h.QueryFullPage(context.Background(), query, "../private", first.Cursor, 2); err == nil {
		t.Fatal("path-like page boundary accepted")
	}
	items[0].Target.Details["active_count"]++
	if _, _, err := h.Apply(items); err != nil {
		t.Fatal(err)
	}
	if _, err := h.QueryFullPage(context.Background(), query, first.NextPage, first.Cursor, 2); !errors.Is(err, ErrPageSnapshotChanged) {
		t.Fatalf("stale revision boundary not fenced: %v", err)
	}
	if _, err := h.QueryFullPage(context.Background(), HubQuery{Scope: scope, RunID: "run_wrong"}, "", "", 2); err == nil {
		t.Fatal("run replacement query accepted")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := h.QueryFullPage(ctx, query, "", "", 2); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled page query inspected cache: %v", err)
	}
}

func BenchmarkHubPagedFullByCatalogSize(b *testing.B) {
	for _, size := range []int{512, 8192} {
		b.Run(fmt.Sprintf("target_%d", size), func(b *testing.B) {
			h, err := NewHub("run_one", HubOptions{TargetLimit: size})
			if err != nil {
				b.Fatal(err)
			}
			defer h.Close()
			snapshot := make([]BoundTarget, 0, size)
			for i := 0; i < size; i++ {
				snapshot = append(snapshot, hubTarget(fmt.Sprintf("service:component_%05d", i), "", false))
			}
			if _, _, err := h.Apply(snapshot); err != nil {
				b.Fatal(err)
			}
			scope, err := NewScope(Grant{SubjectKind: SubjectRuntimeOperator, PrincipalID: "benchmark", RunID: "run_one", AllTargets: true, IncludeGlobal: true})
			if err != nil {
				b.Fatal(err)
			}
			query := HubQuery{Scope: scope, RunID: "run_one"}
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				page, err := h.QueryFullPage(context.Background(), query, "", "", 512)
				if err != nil || len(page.Targets) != 512 {
					b.Fatalf("bounded page failed: %v", err)
				}
			}
		})
	}
}
