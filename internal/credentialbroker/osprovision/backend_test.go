package osprovision

import (
	"context"
	"errors"
	"strconv"
	"testing"
)

type fakeAuthority struct {
	uid      int
	root     bool
	consumed int
	reject   bool
}

func (f *fakeAuthority) EffectiveUID(context.Context) (int, error)       { return f.uid, nil }
func (f *fakeAuthority) AuthenticatedRoot(context.Context) (bool, error) { return f.root, nil }
func (f *fakeAuthority) ConsumeApproval(context.Context, Receipt) error {
	f.consumed++
	if f.reject {
		return errors.New("invalid receipt")
	}
	return nil
}

type fakeOS struct {
	state     map[string]Observation
	service   map[string]ServiceState
	calls     []string
	fail      string
	reloads   int
	onService func(ServiceAction)
}

func (f *fakeOS) Service(ctx context.Context, action ServiceAction, r Resource) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	f.calls = append(f.calls, string(action)+":"+r.Name)
	if f.fail == string(action)+":"+r.Name {
		return errors.New("service failure")
	}
	current := f.service[r.Name]
	switch action {
	case EnableService:
		current.Enabled = true
	case DisableService:
		current.Enabled = false
	case StartService:
		current.Active = true
	case StopService:
		current.Active = false
	}
	if f.service == nil {
		f.service = map[string]ServiceState{}
	}
	f.service[r.Name] = current
	if f.onService != nil {
		f.onService(action)
	}
	return nil
}

func (f *fakeOS) InspectService(ctx context.Context, r Resource) (ServiceState, error) {
	if err := ctx.Err(); err != nil {
		return ServiceState{}, err
	}
	if !f.state[r.Name].Exists {
		return ServiceState{}, ErrUnsafe
	}
	return f.service[r.Name], nil
}

func (f *fakeOS) Inspect(_ context.Context, r Resource) (Observation, error) {
	o, ok := f.state[r.Name]
	if !ok {
		return Observation{SafeChain: true, NoFollow: true}, nil
	}
	return o, nil
}
func (f *fakeOS) Create(_ context.Context, r Resource) error {
	f.calls = append(f.calls, "create:"+r.Name)
	if f.fail == "create:"+r.Name {
		return errors.New("create failure")
	}
	f.state[r.Name] = Observation{Exists: true, OperatorOwned: true, SafeChain: true, NoFollow: true, UID: r.UID, GID: r.GID, Mode: r.Mode, Digest: r.Digest}
	return nil
}
func (f *fakeOS) Repair(_ context.Context, r Resource) error {
	f.calls = append(f.calls, "repair:"+r.Name)
	if f.fail == "repair:"+r.Name {
		return errors.New("repair failure")
	}
	f.state[r.Name] = Observation{Exists: true, OperatorOwned: true, SafeChain: true, NoFollow: true, UID: r.UID, GID: r.GID, Mode: r.Mode, Digest: r.Digest}
	return nil
}
func (f *fakeOS) Remove(_ context.Context, r Resource) error {
	f.calls = append(f.calls, "remove:"+r.Name)
	delete(f.state, r.Name)
	return nil
}
func (f *fakeOS) ReloadUnits(context.Context) error {
	f.reloads++
	if f.fail == "reload" {
		return errors.New("reload failure")
	}
	return nil
}
func sample() Proposal {
	return Proposal{Platform: "wsl", Operation: Install, Resources: []Resource{{Kind: Directory, Name: "/run/codemcp/broker", UID: 31001, GID: 31001, Mode: 0700}, {Kind: Unit, Name: "/etc/systemd/system/codemcp-credential-broker.service", Digest: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}}
}
func setup(t *testing.T, p Proposal) (Receipt, *fakeAuthority, *fakeOS) {
	t.Helper()
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	d, e := Digest(p)
	if e != nil {
		t.Fatal(e)
	}
	return Receipt{ProposalDigest: d, Operation: p.Operation, Operator: "approved-human", Nonce: "one-shot"}, &fakeAuthority{root: true}, &fakeOS{state: map[string]Observation{}}
}
func TestAuthorizationAndNoMutation(t *testing.T) {
	p := sample()
	r, a, b := setup(t, p)
	a.uid = 1000
	if _, e := Execute(context.Background(), p, r, a, b); !errors.Is(e, ErrAuthority) {
		t.Fatal(e)
	}
	a.uid = 0
	a.root = false
	if _, e := Execute(context.Background(), p, r, a, b); !errors.Is(e, ErrAuthority) {
		t.Fatal(e)
	}
	a.root = true
	r.Nonce = ""
	if _, e := Execute(context.Background(), p, r, a, b); !errors.Is(e, ErrAuthority) {
		t.Fatal(e)
	}
	if len(b.calls) != 0 || a.consumed != 0 {
		t.Fatal("unauthorized mutation")
	}
}
func TestInstallIdempotenceAndUninstall(t *testing.T) {
	p := sample()
	r, a, b := setup(t, p)
	v, e := Execute(context.Background(), p, r, a, b)
	if e != nil || !v.Changed || b.reloads != 1 {
		t.Fatalf("%+v %v", v, e)
	}
	v, e = Execute(context.Background(), p, r, a, b)
	if e != nil || v.Changed || b.reloads != 1 {
		t.Fatalf("%+v %v", v, e)
	}
	p.Operation = Uninstall
	r, _, _ = setup(t, p)
	v, e = Execute(context.Background(), p, r, a, b)
	if e != nil || !v.Changed || b.reloads != 2 || len(b.state) != 0 {
		t.Fatalf("%+v %v", v, e)
	}
}
func TestNoFollowAndOwnershipFailClosed(t *testing.T) {
	p := sample()
	r, a, b := setup(t, p)
	b.state[p.Resources[0].Name] = Observation{Exists: true, SafeChain: false, NoFollow: true, OperatorOwned: true, UID: 31001, GID: 31001, Mode: 0700}
	if _, e := Execute(context.Background(), p, r, a, b); !errors.Is(e, ErrUnsafe) {
		t.Fatal(e)
	}
	if len(b.calls) != 0 {
		t.Fatal(b.calls)
	}
	b.state[p.Resources[0].Name] = Observation{Exists: true, SafeChain: true, NoFollow: true, UID: 31001, GID: 31001, Mode: 0700}
	if _, e := Execute(context.Background(), p, r, a, b); !errors.Is(e, ErrUnsafe) {
		t.Fatal(e)
	}
}
func TestRollbackOnlyCreatedResources(t *testing.T) {
	p := sample()
	r, a, b := setup(t, p)
	b.fail = "reload"
	v, e := Execute(context.Background(), p, r, a, b)
	if e == nil || len(b.state) != 0 || len(v.Events) != 4 {
		t.Fatalf("%+v %v", v, e)
	}
}
func TestInvalidPathRejectedBeforeApproval(t *testing.T) {
	p := sample()
	p.Resources[0].Name = "/run/codemcp/broker/../../etc/passwd"
	r, a, b := setup(t, sample())
	if _, e := Execute(context.Background(), p, r, a, b); !errors.Is(e, ErrUnsafe) {
		t.Fatal(e)
	}
	if a.consumed != 0 {
		t.Fatal("approval consumed")
	}
}

func TestResourceIdentityBoundsBeforeApproval(t *testing.T) {
	for _, resource := range []Resource{
		{Kind: Principal, Name: "cm_worker", UID: 31002, GID: 31002},
		{Kind: Directory, Name: "/run/codemcp/worker", UID: 31002, GID: 31002, Mode: 0700},
	} {
		for _, field := range []string{"uid", "gid"} {
			for _, value := range []int64{-1, 0, 1<<32 - 1, 1 << 32, 1<<32 + 31002, 1<<63 - 1} {
				if strconv.IntSize == 32 && value > 1<<31-1 {
					continue
				}
				t.Run(string(resource.Kind)+"/"+field+"/"+strconv.FormatInt(value, 10), func(t *testing.T) {
					bad := resource
					if field == "uid" {
						bad.UID = int(value)
					} else {
						bad.GID = int(value)
					}
					p := sample()
					receipt, authority, backend := setup(t, p)
					p.Resources = append(p.Resources, bad)
					if _, err := Digest(p); !errors.Is(err, ErrUnsafe) {
						t.Fatalf("unsafe identity accepted for signing: %v", err)
					}
					if _, err := Execute(context.Background(), p, receipt, authority, backend); !errors.Is(err, ErrUnsafe) {
						t.Fatalf("unsafe identity accepted for execution: %v", err)
					}
					if authority.consumed != 0 || len(backend.calls) != 0 || backend.reloads != 0 || len(backend.state) != 0 {
						t.Fatal("invalid identity reached approval or OS mutation")
					}
				})
			}
		}
	}
}

func TestResourceIdentityValidBounds(t *testing.T) {
	for _, value := range []int64{1, 1<<31 - 1, 1<<32 - 2} {
		if strconv.IntSize == 32 && value > 1<<31-1 {
			continue
		}
		for _, r := range []Resource{
			{Kind: Principal, Name: "cm_worker", UID: int(value), GID: int(value)},
			{Kind: Directory, Name: "/run/codemcp/worker", UID: int(value), GID: int(value), Mode: 0700},
		} {
			if err := r.Validate(); err != nil {
				t.Fatalf("valid identity rejected: %+v: %v", r, err)
			}
		}
	}
}

func TestDistinctBrokerAndWorkerPrincipalsRequired(t *testing.T) {
	base := sample()
	base.Resources = append(base.Resources,
		Resource{Kind: Principal, Name: "cm_broker", UID: 32001, GID: 32001},
		Resource{Kind: Principal, Name: "cm_worker", UID: 32002, GID: 32002})
	if _, err := Digest(base); err != nil {
		t.Fatalf("distinct principals refused: %v", err)
	}
	for _, mutate := range []func(*Resource){
		func(r *Resource) { r.UID = 32001 },
		func(r *Resource) { r.GID = 32001 },
	} {
		bad := base
		bad.Resources = append([]Resource(nil), base.Resources...)
		mutate(&bad.Resources[len(bad.Resources)-1])
		if _, err := Digest(bad); !errors.Is(err, ErrUnsafe) {
			t.Fatalf("cross-principal identity collision accepted: %+v, %v", bad.Resources, err)
		}
	}
}

func TestServiceLifecycleOrderAndFailClosedUninstall(t *testing.T) {
	p := sample()
	receipt, authority, backend := setup(t, p)
	if _, err := Execute(context.Background(), p, receipt, authority, backend); err != nil {
		t.Fatal(err)
	}
	unit := p.Resources[1]
	if n := len(backend.calls); n < 2 || backend.calls[n-2] != "enable:"+unit.Name || backend.calls[n-1] != "start:"+unit.Name {
		t.Fatalf("install did not enable and start unit: %+v", backend.calls)
	}
	p.Operation = Uninstall
	receipt, _, _ = setup(t, p)
	backend.fail = "stop:" + unit.Name
	before := len(backend.calls)
	if _, err := Execute(context.Background(), p, receipt, authority, backend); !errors.Is(err, ErrUnsafe) {
		t.Fatalf("failed stop allowed uninstall: %v", err)
	}
	if len(backend.state) != 2 || len(backend.calls) != before+1 {
		t.Fatalf("uninstall changed resources after failed stop: %+v", backend.calls)
	}
	backend.fail = ""
	before = len(backend.calls)
	if _, err := Execute(context.Background(), p, receipt, authority, backend); err != nil {
		t.Fatal(err)
	}
	if backend.calls[before] != "stop:"+unit.Name || backend.calls[before+1] != "disable:"+unit.Name ||
		backend.calls[before+2] != "remove:"+unit.Name {
		t.Fatalf("unit removed before service stop/disable: %+v", backend.calls[before:])
	}
}

func TestServiceRollbackRestoresExistingStateOnFailedDisable(t *testing.T) {
	p := sample()
	receipt, authority, backend := setup(t, p)
	if _, err := Execute(context.Background(), p, receipt, authority, backend); err != nil {
		t.Fatal(err)
	}
	unit := p.Resources[1]
	beforeCalls := len(backend.calls)
	if _, err := Execute(context.Background(), p, receipt, authority, backend); err != nil || len(backend.calls) != beforeCalls {
		t.Fatalf("idempotent service start changed state: %v, %+v", err, backend.calls[beforeCalls:])
	}
	p.Operation = Uninstall
	receipt, _, _ = setup(t, p)
	backend.fail = "disable:" + unit.Name
	result, err := Execute(context.Background(), p, receipt, authority, backend)
	if !errors.Is(err, ErrUnsafe) {
		t.Fatalf("disable failure accepted: %+v, %v", result, err)
	}
	if backend.service[unit.Name] != (ServiceState{Enabled: true, Active: true}) || len(backend.state) != len(p.Resources) {
		t.Fatalf("failed uninstall did not restore existing service: %+v, %+v", backend.service, backend.state)
	}
	if n := len(backend.calls); n < 3 || backend.calls[n-3] != "stop:"+unit.Name || backend.calls[n-2] != "disable:"+unit.Name || backend.calls[n-1] != "start:"+unit.Name {
		t.Fatalf("unexpected service compensation order: %+v", backend.calls)
	}
}

func TestCancelledProvisioningUsesBoundedIndependentRollbackContext(t *testing.T) {
	p := sample()
	receipt, authority, backend := setup(t, p)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	backend.onService = func(action ServiceAction) {
		if action == EnableService {
			cancel()
		}
	}
	_, err := Execute(ctx, p, receipt, authority, backend)
	if !errors.Is(err, context.Canceled) || len(backend.state) != 0 {
		t.Fatalf("cancelled provision did not safely compensate: %v, %+v", err, backend.state)
	}
	if backend.service[p.Resources[1].Name] != (ServiceState{}) {
		t.Fatalf("cancelled service retained enabled state: %+v", backend.service)
	}
}

func TestNoServiceStatePreflightNeverMutates(t *testing.T) {
	p := sample()
	receipt, authority, _ := setup(t, p)
	b := &serviceBlindBackend{backend: &fakeOS{state: map[string]Observation{}}}
	_, err := Execute(context.Background(), p, receipt, authority, b)
	if !errors.Is(err, ErrUnsupported) || len(b.backend.calls) != 0 {
		t.Fatalf("missing service state accepted: %+v %v", b.backend.calls, err)
	}
}

type serviceBlindBackend struct{ backend *fakeOS }

func (b *serviceBlindBackend) Inspect(ctx context.Context, r Resource) (Observation, error) {
	return b.backend.Inspect(ctx, r)
}
func (b *serviceBlindBackend) Create(ctx context.Context, r Resource) error {
	return b.backend.Create(ctx, r)
}
func (b *serviceBlindBackend) Repair(ctx context.Context, r Resource) error {
	return b.backend.Repair(ctx, r)
}
func (b *serviceBlindBackend) Remove(ctx context.Context, r Resource) error {
	return b.backend.Remove(ctx, r)
}
func (b *serviceBlindBackend) ReloadUnits(ctx context.Context) error {
	return b.backend.ReloadUnits(ctx)
}
func (b *serviceBlindBackend) Service(ctx context.Context, action ServiceAction, r Resource) error {
	return b.backend.Service(ctx, action, r)
}

func TestRepairOwnedUnitOnlyAndRollbackFailure(t *testing.T) {
	p := sample()
	p.Operation = Repair
	receipt, authority, backend := setup(t, p)
	unit := p.Resources[1]
	backend.state[unit.Name] = Observation{Exists: true, OperatorOwned: true, SafeChain: true, NoFollow: true, Digest: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}
	result, err := Execute(context.Background(), p, receipt, authority, backend)
	if err != nil || !result.Changed || backend.state[unit.Name].Digest != unit.Digest {
		t.Fatalf("owned service repair not invoked: %+v, %v, %+v", result, err, backend.state)
	}
	if backend.reloads != 1 {
		t.Fatal("repaired service did not reload")
	}
	backend.state[unit.Name] = Observation{Exists: true, SafeChain: true, NoFollow: true, Digest: unit.Digest}
	before := len(backend.calls)
	if _, err := Execute(context.Background(), p, receipt, authority, backend); !errors.Is(err, ErrUnsafe) {
		t.Fatalf("foreign service repair accepted: %v", err)
	}
	if len(backend.calls) != before {
		t.Fatal("foreign service mutated")
	}
}
