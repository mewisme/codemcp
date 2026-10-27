package winprovision

import (
	"errors"
	"io/fs"
	"strings"
	"sync"
	"testing"
)

func TestServiceOwnershipSurvivesRestartWithoutAdoptingNames(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	resources, _ := (Proposal{Operation: Install}).resources()
	resource := resources[2]
	token := strings.Repeat("a", 64)
	name, err := serviceOwnershipName(resource, token)
	if err != nil {
		t.Fatal(err)
	}
	record, err := encodeServiceOwnership(resource, token)
	if err != nil {
		t.Fatal(err)
	}
	persisted := map[string][]byte{name: append([]byte(nil), record...)}
	reopen := func() func(string) ([]byte, error) {
		return func(name string) ([]byte, error) {
			data, found := persisted[name]
			if !found {
				return nil, fs.ErrNotExist
			}
			return append([]byte(nil), data...), nil
		}
	}
	for i := 0; i < 3; i++ {
		got, err := readServiceOwnership(resource, serviceOwnershipPrefix+token, reopen())
		if err != nil || got != token {
			t.Fatalf("restart lost sealed owner: %q %v", got, err)
		}
	}
	for _, description := range []string{resource.Name, "", serviceOwnershipPrefix + strings.Repeat("b", 64)} {
		if _, err := readServiceOwnership(resource, description, reopen()); !errors.Is(err, ErrUnsafe) {
			t.Fatalf("unowned name or replacement adopted: %q %v", description, err)
		}
	}
	if _, err := readServiceOwnership(resources[3], serviceOwnershipPrefix+token, reopen()); !errors.Is(err, ErrUnsafe) {
		t.Fatal("foreign service inherited ownership")
	}
	persisted["retired-"+name] = record
	if _, err := readServiceOwnership(resource, serviceOwnershipPrefix+token, reopen()); !errors.Is(err, ErrUnsafe) {
		t.Fatal("retired service marker resurrected ownership")
	}
}

func TestServiceOwnershipRejectsCorruptAmbiguousAndInaccessibleRecords(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	resources, _ := (Proposal{Operation: Install}).resources()
	resource := resources[2]
	token := strings.Repeat("a", 64)
	name, _ := serviceOwnershipName(resource, token)
	valid, _ := encodeServiceOwnership(resource, token)
	for _, raw := range []string{
		string(valid) + " ",
		strings.Replace(string(valid), `"version":1`, `"version":1,"version":1`, 1),
		strings.Replace(string(valid), `"version":1`, `"version":1,"unknown":true`, 1),
		strings.Replace(string(valid), token, strings.Repeat("b", 64), 1),
		"{}", "null", strings.Repeat(" ", 2049),
	} {
		if decodeServiceOwnership([]byte(raw), resource, token) == nil {
			t.Fatalf("invalid ownership record accepted: %q", raw)
		}
	}
	denied := errors.New("permission denied")
	for _, failedName := range []string{name, "retired-" + name} {
		_, err := readServiceOwnership(resource, serviceOwnershipPrefix+token, func(requested string) ([]byte, error) {
			if requested == failedName {
				return nil, denied
			}
			if requested == name {
				return valid, nil
			}
			return nil, fs.ErrNotExist
		})
		if !errors.Is(err, ErrUnsafe) {
			t.Fatalf("unreadable proof accepted: %v", err)
		}
	}
	for _, bad := range []string{"", "../other", strings.Repeat("A", 64), strings.Repeat("a", 63)} {
		if _, err := serviceOwnershipName(resource, bad); err == nil {
			t.Fatalf("unsafe token accepted: %q", bad)
		}
	}
	resource.Image += ".foreign"
	if _, err := encodeServiceOwnership(resource, token); err == nil {
		t.Fatal("unrecognized executable gained an ownership seal")
	}
}

func TestNativeOwnershipGrantPinsOnlyItsCreatedInstance(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	resources, _ := (Proposal{Operation: Install}).resources()
	resource, foreign := resources[2], resources[3]
	key := string(resource.Kind) + ":" + resource.Name
	original, created := strings.Repeat("a", 64), strings.Repeat("b", 64)
	p := &nativePermit{changes: map[string]string{key: "create"}, used: map[string]bool{},
		reverted: map[string]bool{}, expected: map[string]string{key: original}}
	if p.bindCreated(resource, created) || p.inFlight(resource, "create", false) {
		t.Fatal("ownership was bound before operation admission")
	}
	if !p.claim(resource, "create", false) || !p.inFlight(resource, "create", false) {
		t.Fatal("admitted create did not retain scope")
	}
	if p.bindCreated(foreign, created) {
		t.Fatal("foreign service was bound")
	}
	var wg sync.WaitGroup
	accepted := make(chan bool, 8)
	for i := 0; i < cap(accepted); i++ {
		wg.Go(func() { accepted <- p.bindCreated(resource, created) })
	}
	wg.Wait()
	close(accepted)
	count := 0
	for success := range accepted {
		if success {
			count++
		}
	}
	if count != 1 || p.ownership(resource, true) != created || p.ownership(resource, false) != original ||
		p.ownership(foreign, true) != "" {
		t.Fatal("created instance identity was replayed or broadened")
	}
	if !p.claim(resource, "remove", true) || !p.inFlight(resource, "remove", true) ||
		p.inFlight(resource, "create", false) {
		t.Fatal("rollback failed to fence forward ownership")
	}
}
