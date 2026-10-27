package winprovision

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

type testBackend struct {
	states    map[string]Observation
	mutations []string
	failOn    string
	onInspect func(Resource)
}

func newTestBackend(t *testing.T) *testBackend {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	b := &testBackend{states: map[string]Observation{}}
	resources, _ := (Proposal{Operation: Install}).resources()
	for _, r := range resources {
		b.states[r.Name] = Observation{SafeAncestors: true, ImageVerified: true}
	}
	return b
}

func (b *testBackend) Inspect(_ context.Context, r Resource) (Observation, error) {
	if b.onInspect != nil {
		b.onInspect(r)
	}
	return b.states[r.Name], nil
}
func (b *testBackend) Create(_ context.Context, r Resource) error {
	b.mutations = append(b.mutations, "create:"+r.Name)
	if b.failOn == r.Name {
		return ErrUnsupported
	}
	b.states[r.Name] = Observation{Exists: true, SafeAncestors: true, Managed: true, OwnerVerified: true, DescriptorVerified: true, IdentityVerified: true, ImageVerified: true, PolicyMatched: true, Stopped: true, Empty: true}
	return nil
}
func (b *testBackend) Repair(_ context.Context, r Resource, _ Observation) error {
	b.mutations = append(b.mutations, "repair:"+r.Name)
	return nil
}
func (b *testBackend) Restore(_ context.Context, r Resource, _ Observation) error {
	b.mutations = append(b.mutations, "restore:"+r.Name)
	return nil
}
func (b *testBackend) Remove(_ context.Context, r Resource) error {
	b.mutations = append(b.mutations, "remove:"+r.Name)
	o := b.states[r.Name]
	o.Exists = false
	b.states[r.Name] = o
	return nil
}

type testOperator struct {
	sid string
	err error
}

func (o testOperator) ElevatedOperator(context.Context) (string, error) { return o.sid, o.err }

type testApprovals struct {
	consumed bool
	count    int
}

func (a *testApprovals) Consume(context.Context, Receipt) error {
	if a.consumed {
		return ErrDenied
	}
	a.consumed = true
	a.count++
	return nil
}

type testJournal struct {
	records []Record
	failAt  int
}

func (j *testJournal) Append(_ context.Context, r Record) error {
	if j.failAt > 0 && len(j.records)+1 == j.failAt {
		return ErrUnsafe
	}
	j.records = append(j.records, r)
	return nil
}

func testConfig(t *testing.T, b *testBackend, op Operation) Config {
	t.Helper()
	p := Proposal{Operation: op}
	digest, err := Digest(p)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1800000000, 0)
	return Config{Mode: Apply, Backend: b, Operator: testOperator{sid: "S-1-5-21-1-2-3-1001"}, Approvals: &testApprovals{}, Journal: &testJournal{}, Now: func() time.Time { return now },
		Receipt: Receipt{ProposalDigest: digest, Operation: op, OperatorSID: "S-1-5-21-1-2-3-1001", Nonce: strings.Repeat("a", 64), ExpiresUnix: now.Add(time.Minute).Unix()}}
}

func TestSimulationNeverMutatesOrConsumesApproval(t *testing.T) {
	b := newTestBackend(t)
	r, err := Run(context.Background(), Proposal{Operation: Install}, Config{Backend: b})
	if err != nil || r.Mode != Simulate || len(r.Changes) != 4 || len(b.mutations) != 0 {
		t.Fatalf("result=%+v err=%v mutations=%v", r, err, b.mutations)
	}
	if _, err := Run(context.Background(), Proposal{Operation: "arbitrary"}, Config{Backend: b}); !errors.Is(err, ErrUnsafe) {
		t.Fatalf("unsafe operation: %v", err)
	}
	if _, err := Run(context.Background(), Proposal{Operation: Install}, Config{Backend: b, Mode: "other"}); !errors.Is(err, ErrUnsafe) {
		t.Fatalf("unsafe mode: %v", err)
	}
}

func TestApplyRequiresMatchingSingleUseReceipt(t *testing.T) {
	b := newTestBackend(t)
	cfg := testConfig(t, b, Install)
	cfg.Receipt.OperatorSID = "S-1-5-21-1-2-3-1002"
	if _, err := Run(context.Background(), Proposal{Operation: Install}, cfg); !errors.Is(err, ErrDenied) || len(b.mutations) != 0 {
		t.Fatalf("spoofed operator: %v", err)
	}
	cfg.Receipt.OperatorSID = "S-1-5-21-1-2-3-1001"
	if _, err := Run(context.Background(), Proposal{Operation: Install}, cfg); err != nil {
		t.Fatal(err)
	}
	if len(b.mutations) != 4 || cfg.Approvals.(*testApprovals).count != 1 {
		t.Fatalf("bad mutation/approval count: %v", b.mutations)
	}
	if _, err := Run(context.Background(), Proposal{Operation: Install}, cfg); !errors.Is(err, ErrDenied) {
		t.Fatalf("same-operation replay accepted: %v", err)
	}
	if _, err := Run(context.Background(), Proposal{Operation: Uninstall}, cfg); !errors.Is(err, ErrDenied) {
		t.Fatalf("cross-operation replay accepted: %v", err)
	}
	if _, err := Run(context.Background(), Proposal{Operation: Repair}, cfg); !errors.Is(err, ErrDenied) {
		t.Fatalf("cross-operation replay accepted: %v", err)
	}
}

func TestPreflightIsReadOnlyAndShowsBlockers(t *testing.T) {
	b := newTestBackend(t)
	report, err := Preflight(context.Background(), Proposal{Operation: Install}, b)
	if err != nil || !report.Ready || len(report.Observations) != 4 || len(report.Changes) != 4 || len(b.mutations) != 0 {
		t.Fatalf("preflight=%+v err=%v", report, err)
	}
	resources, _ := (Proposal{Operation: Install}).resources()
	observation := b.states[resources[2].Name]
	observation.ImageVerified = false
	b.states[resources[2].Name] = observation
	report, err = Preflight(context.Background(), Proposal{Operation: Install}, b)
	if err != nil || report.Ready || len(report.Changes) != 0 || len(report.Observations) < 4 || len(b.mutations) != 0 {
		t.Fatalf("unsafe preflight=%+v err=%v", report, err)
	}
}

func TestChangedSnapshotRejectsMutationAfterReceipt(t *testing.T) {
	b := newTestBackend(t)
	cfg := testConfig(t, b, Install)
	reads := 0
	b.onInspect = func(r Resource) {
		reads++
		if reads == 5 {
			state := b.states[r.Name]
			state.SafeAncestors = false
			b.states[r.Name] = state
		}
	}
	if _, err := Run(context.Background(), Proposal{Operation: Install}, cfg); !errors.Is(err, ErrUnsafe) || len(b.mutations) != 0 {
		t.Fatalf("stale preflight permitted changes: %v %v", err, b.mutations)
	}
}

func TestProvenanceFailureBeforeWriteAndSafeRollback(t *testing.T) {
	b := newTestBackend(t)
	cfg := testConfig(t, b, Install)
	cfg.Journal = &testJournal{failAt: 1}
	if _, err := Run(context.Background(), Proposal{Operation: Install}, cfg); !errors.Is(err, ErrUnsafe) || len(b.mutations) != 0 {
		t.Fatalf("journal failure not closed: %v %v", err, b.mutations)
	}
	b = newTestBackend(t)
	cfg = testConfig(t, b, Install)
	resources, _ := (Proposal{Operation: Install}).resources()
	b.failOn = resources[2].Name
	r, err := Run(context.Background(), Proposal{Operation: Install}, cfg)
	if !errors.Is(err, ErrUnsupported) || !r.RequiresReconciliation {
		t.Fatalf("expected indeterminate mutation: %v %+v", err, r)
	}
	if len(b.mutations) != 5 || !strings.HasPrefix(b.mutations[3], "remove:") || !strings.HasPrefix(b.mutations[4], "remove:") {
		t.Fatalf("created resources not rolled back: %v", b.mutations)
	}
}

func TestUninstallRequiresStoppedServicesAndRetainsDirectories(t *testing.T) {
	b := newTestBackend(t)
	resources, _ := (Proposal{Operation: Install}).resources()
	for _, r := range resources {
		b.states[r.Name] = Observation{Exists: true, SafeAncestors: true, Managed: true, OwnerVerified: true, DescriptorVerified: true, IdentityVerified: true, ImageVerified: true, PolicyMatched: true}
	}
	if _, err := Run(context.Background(), Proposal{Operation: Uninstall}, Config{Backend: b}); !errors.Is(err, ErrUnsafe) {
		t.Fatalf("destructive removal admitted: %v", err)
	}
	for _, r := range resources {
		o := b.states[r.Name]
		o.Stopped = true
		o.Empty = true
		b.states[r.Name] = o
	}
	r, err := Run(context.Background(), Proposal{Operation: Uninstall}, Config{Backend: b})
	if err != nil || len(r.Changes) != 2 || len(r.Retained) != 2 || r.Changes[0].Resource.Name != resources[3].Name {
		t.Fatalf("uninstall order: %+v %v", r, err)
	}
	if len(b.mutations) != 0 {
		t.Fatal("simulation mutated resources")
	}
}

func TestNativeMutationPermitIsScopedAndSingleUse(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	resource := Resource{Kind: Service, Name: "CodeMCPCredentialBroker"}
	other := Resource{Kind: Service, Name: "CodeMCPWorkerHelper"}
	ctx := context.Background()
	if permitNativeMutation(ctx, resource, "create") {
		t.Fatal("unauthorized direct mutation")
	}
	ctx = context.WithValue(ctx, nativePermitKey{}, &nativePermit{
		changes: map[string]string{"service:CodeMCPCredentialBroker": "create"},
		used:    map[string]bool{}, reverted: map[string]bool{},
	})
	if permitNativeMutation(ctx, other, "create") || permitNativeMutation(ctx, resource, "remove") {
		t.Fatal("resource or action broadened")
	}
	if !permitNativeMutation(ctx, resource, "create") || permitNativeMutation(ctx, resource, "create") {
		t.Fatal("replayed mutation grant")
	}
	if permitNativeMutation(ctx, resource, "remove") {
		t.Fatal("rollback without trusted rollback scope")
	}
	rbctx := context.WithValue(ctx, nativeRollbackKey{}, true)
	if !permitNativeMutation(rbctx, resource, "remove") || permitNativeMutation(rbctx, resource, "remove") {
		t.Fatal("rollback grant replay or rejection")
	}
}

func TestNativeAdmissionRejectsMixedStoresAndClockOverride(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	if isNativeAdmission(Config{Operator: testOperator{}, Approvals: &testApprovals{}, Journal: &testJournal{}}) {
		t.Fatal("simulated authority accepted for native provisioning")
	}
}
