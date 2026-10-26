package cftunnel

import (
	"context"
	"errors"
	"testing"
)

func TestLinkedLibraryStatus(t *testing.T) {
	status, err := New(Options{}).Status()
	if err != nil {
		t.Fatal(err)
	}
	if status.Platform == "" || status.Consumer == "" || status.ManagedSupported || status.ManagedInstalled || status.Path != "" {
		t.Fatalf("status=%+v", status)
	}
	if status.Source != SourceUnavailable && status.Source != SourceLinked {
		t.Fatalf("unexpected source: %s", status.Source)
	}
	if status.Source == SourceLinked && (!status.Verified || status.Version == "") {
		t.Fatalf("linked module without version: %+v", status)
	}
	result, err := New(Options{}).Probe(context.Background())
	if status.Source == SourceLinked && (err != nil || result.Version != status.Version) {
		t.Fatalf("probe=%+v err=%v", result, err)
	}
	if status.Source == SourceUnavailable && err == nil {
		t.Fatal("missing linked module probe succeeded")
	}
}
func TestBinaryLifecycleUnsupported(t *testing.T) {
	manager := New(Options{})
	if _, err := manager.Install(context.Background()); !errors.Is(err, ErrLinkedLibrary) {
		t.Fatal(err)
	}
	if _, err := manager.Update(context.Background()); !errors.Is(err, ErrLinkedLibrary) {
		t.Fatal(err)
	}
	if _, err := manager.Remove(); !errors.Is(err, ErrLinkedLibrary) {
		t.Fatal(err)
	}
	if _, err := manager.ResolvePath(); !errors.Is(err, ErrLinkedLibrary) {
		t.Fatal(err)
	}
}
func TestProbeCancelled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := New(Options{}).Probe(ctx); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}
