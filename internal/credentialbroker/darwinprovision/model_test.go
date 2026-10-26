package darwinprovision

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

func testConfig() Config {
	return Config{
		Controller:   Identity{Name: "mew", UID: 501, GID: 20},
		Broker:       Identity{Name: BrokerName, UID: 420, GID: 420},
		Worker:       Identity{Name: WorkerName, UID: 421, GID: 421},
		BrokerBinary: BinarySignature{SHA256: strings.Repeat("a", 64), TeamID: "ABCDE12345"},
		HelperBinary: BinarySignature{SHA256: strings.Repeat("b", 64), TeamID: "ABCDE12345"},
	}
}

func testReceipt(t *testing.T, p Proposal) Receipt {
	t.Helper()
	d, err := Digest(p)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte(t.Name() + string(p.Operation)))
	return Receipt{ProposalDigest: d, Operation: p.Operation, OperatorUID: p.Config.Controller.UID,
		Nonce: hex.EncodeToString(sum[:]), ExpiresAt: time.Now().Add(2 * time.Minute).Unix()}
}

type fakeAuthority struct{ spent map[string]bool }

func (a *fakeAuthority) Consume(_ context.Context, p Proposal, r Receipt) error {
	if !validReceipt(p, r, time.Now()) || a.spent[r.Nonce] {
		return ErrAuthority
	}
	a.spent[r.Nonce] = true
	return nil
}

type fakeHost struct {
	resources map[string]Observation
	journal   []Step
	began     bool
	closed    bool
	orphan    bool
	failAt    string
	failUndo  bool
}

func newFakeHost() *fakeHost { return &fakeHost{resources: map[string]Observation{}} }
func (h *fakeHost) Inspect(_ context.Context, r Resource) (Observation, error) {
	if h.failAt == "inspect:"+r.Name {
		return Observation{}, ErrUnsafe
	}
	return h.resources[r.Name], nil
}
func (h *fakeHost) Begin(_ context.Context, _ Proposal, _ Receipt) error {
	if h.orphan || h.began {
		return ErrUnsafe
	}
	h.began = true
	return nil
}
func (h *fakeHost) Checkpoint(_ context.Context, s Step) error {
	if h.failAt == "checkpoint:"+s.Action+":"+s.Resource.Name {
		return ErrUnsafe
	}
	h.journal = append(h.journal, s)
	return nil
}
func (h *fakeHost) Apply(_ context.Context, op Operation, r Resource) error {
	if h.failAt == "apply:"+r.Name {
		return ErrUnsafe
	}
	if op == Uninstall {
		delete(h.resources, r.Name)
	} else {
		h.resources[r.Name] = Observation{Exists: true, Owned: true, UID: r.UID, GID: r.GID, Digest: r.Digest}
	}
	return nil
}
func (h *fakeHost) Undo(_ context.Context, op Operation, r Resource) error {
	if h.failAt == "undo:"+r.Name || h.failUndo && r.Name == WorkerName {
		return ErrUnsafe
	}
	if op == Uninstall {
		return ErrUnsafe
	}
	delete(h.resources, r.Name)
	return nil
}
func (h *fakeHost) Finish(context.Context) error {
	if h.failAt == "finish" {
		return ErrUnsafe
	}
	h.orphan = false
	return nil
}
func (h *fakeHost) Close() error { h.closed = true; return nil }

func TestFixedPlanAndIdentitySeparation(t *testing.T) {
	c := testConfig()
	for _, op := range []Operation{Install, Repair, Uninstall} {
		p, err := Preview(c, op)
		if err != nil {
			t.Fatal(err)
		}
		if p.Platform != "darwin" || len(p.Resources) != 4 || p.Resources[0].Name != BrokerName || p.Resources[1].Name != WorkerName ||
			p.Resources[2].Name != BrokerPlist || p.Resources[3].Name != HelperPlist {
			t.Fatalf("nonfixed proposal: %+v", p)
		}
		if _, err = Digest(p); err != nil {
			t.Fatal(err)
		}
		p.Resources[3].Digest = "forged"
		if _, err = Digest(p); !errors.Is(err, ErrUnsafe) {
			t.Fatalf("modified plist accepted: %v", err)
		}
	}
	invalid := []Config{}
	wrong := c
	wrong.Broker.UID = wrong.Worker.UID
	invalid = append(invalid, wrong)
	wrong = c
	wrong.Worker.GID = wrong.Controller.GID
	invalid = append(invalid, wrong)
	wrong = c
	wrong.Broker.Name = c.Controller.Name
	invalid = append(invalid, wrong)
	wrong = c
	wrong.Controller.Name = "-dscl"
	invalid = append(invalid, wrong)
	wrong = c
	wrong.BrokerBinary.SHA256 = ""
	invalid = append(invalid, wrong)
	wrong = c
	wrong.HelperBinary.TeamID = "different!"
	invalid = append(invalid, wrong)
	wrong = c
	wrong.Controller.Name = ".."
	invalid = append(invalid, wrong)
	wrong = c
	wrong.Worker.UID = ^uint32(0)
	invalid = append(invalid, wrong)
	for _, bad := range invalid {
		if _, err := Preview(bad, Install); !errors.Is(err, ErrUnsafe) {
			t.Fatalf("unsafe identities accepted: %+v", bad)
		}
	}
	for name, data := range FixedPlists() {
		if len(data) == 0 || len(data) > 32768 {
			t.Fatalf("%s invalid size", name)
		}
	}
}

func TestReceiptScopeReplayAndNoImplicitPermission(t *testing.T) {
	p, _ := Preview(testConfig(), Install)
	r := testReceipt(t, p)
	for _, mutate := range []func(*Receipt){
		func(r *Receipt) { r.OperatorUID++ },
		func(r *Receipt) { r.Nonce = "bad" },
		func(r *Receipt) { r.ExpiresAt = time.Now().Add(24 * time.Hour).Unix() },
		func(r *Receipt) { r.ProposalDigest = "wrong" },
		func(r *Receipt) { r.Operation = Uninstall },
	} {
		bad := r
		mutate(&bad)
		_, err := Execute(context.Background(), p, bad, &fakeAuthority{spent: map[string]bool{}}, newFakeHost())
		if !errors.Is(err, ErrAuthority) {
			t.Fatalf("wrong-scope receipt accepted: %v", err)
		}
	}
	h := newFakeHost()
	a := &fakeAuthority{spent: map[string]bool{}}
	if _, err := Execute(context.Background(), p, r, a, h); err != nil {
		t.Fatal(err)
	}
	if !h.closed || len(h.journal) != 8 {
		t.Fatalf("durable checkpoints missing: %+v", h)
	}
	if _, err := Execute(context.Background(), p, r, a, newFakeHost()); !errors.Is(err, ErrAuthority) {
		t.Fatalf("replay succeeded: %v", err)
	}
	_, err := Execute(context.Background(), p, r, nil, newFakeHost())
	if !errors.Is(err, ErrAuthority) {
		t.Fatalf("no authority accepted: %v", err)
	}
	_, err = Execute(context.Background(), p, r, SystemAuthority{}, NewSystemHost(nil))
	if !errors.Is(err, ErrUnsupported) && !errors.Is(err, ErrAuthority) {
		t.Fatalf("unprivileged real backend accepted: %v", err)
	}
}

func TestApprovalPinsBothBinarySignatures(t *testing.T) {
	base, err := Preview(testConfig(), Install)
	if err != nil {
		t.Fatal(err)
	}
	receipt := testReceipt(t, base)
	for _, change := range []func(*Config){
		func(c *Config) { c.BrokerBinary.SHA256 = strings.Repeat("c", 64) },
		func(c *Config) { c.HelperBinary.SHA256 = strings.Repeat("d", 64) },
		func(c *Config) { c.BrokerBinary.TeamID = "ZZZZZ12345"; c.HelperBinary.TeamID = "ZZZZZ12345" },
	} {
		changed := base.Config
		change(&changed)
		p, err := Preview(changed, Install)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := Execute(context.Background(), p, receipt, &fakeAuthority{spent: map[string]bool{}}, newFakeHost()); !errors.Is(err, ErrAuthority) {
			t.Fatalf("different executable identity accepted on original receipt: %v", err)
		}
	}
}

func TestRepairRejectsAlteredOwnedResourcesBeforeMutation(t *testing.T) {
	p, err := Preview(testConfig(), Repair)
	if err != nil {
		t.Fatal(err)
	}
	h := newFakeHost()
	for _, r := range p.Resources {
		h.resources[r.Name] = Observation{Exists: true, Owned: true, UID: r.UID, GID: r.GID, Digest: r.Digest}
	}
	r := p.Resources[len(p.Resources)-1]
	h.resources[r.Name] = Observation{Exists: true, Owned: true, Digest: strings.Repeat("0", 64)}
	result, err := Execute(context.Background(), p, testReceipt(t, p), &fakeAuthority{spent: map[string]bool{}}, h)
	if !errors.Is(err, ErrUnsafe) || result.Changed || len(h.journal) != 0 {
		t.Fatalf("altered existing resource was mutated: %+v, %v", result, err)
	}
}

func TestUninstallNeverRecreatesDeletedResourcesDuringRollback(t *testing.T) {
	p, err := Preview(testConfig(), Uninstall)
	if err != nil {
		t.Fatal(err)
	}
	h := newFakeHost()
	for _, r := range p.Resources {
		h.resources[r.Name] = Observation{Exists: true, Owned: true, UID: r.UID, GID: r.GID, Digest: r.Digest}
	}
	h.failAt = "apply:" + WorkerName
	result, err := Execute(context.Background(), p, testReceipt(t, p), &fakeAuthority{spent: map[string]bool{}}, h)
	if !errors.Is(err, ErrUnsafe) || !result.ReconciliationRequired || !result.Changed {
		t.Fatalf("uninstall partial failure was not reported: %+v, %v", result, err)
	}
	if h.resources[HelperPlist].Exists || h.resources[BrokerPlist].Exists || !h.resources[WorkerName].Exists {
		t.Fatalf("partial uninstall unexpectedly recreated resources: %+v", h.resources)
	}
}

func TestLifecycleInstallRepairUninstallAndOrphan(t *testing.T) {
	c := testConfig()
	h := newFakeHost()
	a := &fakeAuthority{spent: map[string]bool{}}
	for _, op := range []Operation{Install, Repair, Uninstall} {
		p, _ := Preview(c, op)
		r := testReceipt(t, p)
		result, err := Execute(context.Background(), p, r, a, h)
		if err != nil {
			t.Fatalf("%s: %v", op, err)
		}
		if op == Repair && result.Changed {
			t.Fatal("repair should be idempotent")
		}
		if op != Repair && !result.Changed {
			t.Fatalf("%s: expected change", op)
		}
		if op == Uninstall && result.Steps[0].Resource.Name != HelperPlist {
			t.Fatalf("unsafe uninstall order: %+v", result.Steps)
		}
		h.began = false
		h.closed = false
	}
	p, _ := Preview(c, Install)
	h.orphan = true
	orphanReceipt := testReceipt(t, p)
	sum := sha256.Sum256([]byte("orphan-" + t.Name()))
	orphanReceipt.Nonce = hex.EncodeToString(sum[:])
	_, err := Execute(context.Background(), p, orphanReceipt, a, h)
	if !errors.Is(err, ErrUnsafe) {
		t.Fatalf("orphan ignored: %v", err)
	}
}

func TestPreflightAndPartialRollback(t *testing.T) {
	p, _ := Preview(testConfig(), Install)
	tests := []struct {
		name  string
		setup func(*fakeHost)
	}{
		{"unowned preexisting", func(h *fakeHost) { h.resources[BrokerName] = Observation{Exists: true, Owned: false} }},
		{"changed account", func(h *fakeHost) {
			h.resources[BrokerName] = Observation{Exists: true, Owned: true, UID: 123, GID: 123}
		}},
		{"apply failure", func(h *fakeHost) { h.failAt = "apply:" + BrokerPlist }},
		{"rollback failure", func(h *fakeHost) { h.failAt = "apply:" + BrokerPlist; h.failUndo = true }},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			h := newFakeHost()
			tt.setup(h)
			a := &fakeAuthority{spent: map[string]bool{}}
			result, err := Execute(context.Background(), p, testReceipt(t, p), a, h)
			if err == nil {
				t.Fatal("failure admitted")
			}
			if tt.name == "apply failure" && !result.ReconciliationRequired {
				t.Fatal("uncertain mutation not marked")
			}
			if tt.name == "rollback failure" && (!result.ReconciliationRequired || !h.resources[WorkerName].Exists) {
				t.Fatal("unsafe rollback removed worker or failed to report reconciliation")
			}
			if !h.closed && h.began {
				t.Fatal("journal not closed")
			}
		})
	}
}

func TestCancellationAndCheckpointSafety(t *testing.T) {
	p, _ := Preview(testConfig(), Install)
	h := newFakeHost()
	h.failAt = "checkpoint:applied:" + BrokerName
	result, err := Execute(context.Background(), p, testReceipt(t, p), &fakeAuthority{spent: map[string]bool{}}, h)
	if err == nil || !result.ReconciliationRequired {
		t.Fatalf("lost pending journal: %v %+v", err, result)
	}
	if len(h.journal) != 1 || h.journal[0].Action != "pending" {
		t.Fatalf("wrong intent ordering: %+v", h.journal)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err = Execute(ctx, p, testReceipt(t, p), &fakeAuthority{spent: map[string]bool{}}, newFakeHost())
	if !errors.Is(err, ErrAuthority) {
		t.Fatal(fmt.Errorf("canceled context accepted: %w", err))
	}
}
