package winprovision

import (
	"encoding/binary"
	"errors"
	"strings"
	"testing"
	"unicode/utf16"
)

func TestDirectoryOwnershipPinsTheFilesystemObject(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	resources, _ := (Proposal{Operation: Install}).resources()
	resource := resources[0]
	id := directoryIdentity{Volume: 1, High: 2, Low: 3, CreatedHigh: 4, CreatedLow: 5}
	data, err := encodeDirectoryOwnership(resource, id)
	if err != nil || decodeDirectoryOwnership(data, resource, id) != nil {
		t.Fatalf("owned directory refused: %v", err)
	}
	if id.token() == "" {
		t.Fatal("missing instance identity")
	}
	for _, replacement := range []directoryIdentity{
		{Volume: 9, High: 2, Low: 3, CreatedHigh: 4, CreatedLow: 5},
		{Volume: 1, High: 9, Low: 3, CreatedHigh: 4, CreatedLow: 5},
		{Volume: 1, High: 2, Low: 3, CreatedHigh: 4, CreatedLow: 9},
	} {
		if replacement.token() == id.token() || decodeDirectoryOwnership(data, resource, replacement) == nil {
			t.Fatal("replaced filesystem object inherited ownership")
		}
	}
	if decodeDirectoryOwnership(data, resources[1], id) == nil {
		t.Fatal("ownership crossed directory roles")
	}
	if _, err := encodeDirectoryOwnership(resources[2], id); err == nil {
		t.Fatal("service accepted as directory")
	}
	for _, invalid := range []directoryIdentity{{}, {Volume: 1, High: 1}, {High: 1, CreatedLow: 1}} {
		if _, err := directoryOwnershipName(resource, invalid); err == nil {
			t.Fatal("invalid file identity accepted")
		}
	}
	for _, malformed := range []string{string(data) + " ", strings.Replace(string(data), `"version":1`, `"version":1,"version":1`, 1), "null", "{}", strings.Repeat("x", 2049)} {
		if !errors.Is(decodeDirectoryOwnership([]byte(malformed), resource, id), ErrUnsafe) {
			t.Fatal("corrupt directory ownership accepted")
		}
	}
}

func directoryEntryFixture(names ...string) []byte {
	var data []byte
	for i, name := range names {
		value := utf16.Encode([]rune(name))
		length := 104 + len(value)*2
		size := (length + 7) &^ 7
		entry := make([]byte, size)
		if i+1 < len(names) {
			binary.LittleEndian.PutUint32(entry, uint32(size))
		}
		binary.LittleEndian.PutUint32(entry[60:], uint32(len(value)*2))
		for at, r := range value {
			binary.LittleEndian.PutUint16(entry[104+at*2:], r)
		}
		data = append(data, entry...)
	}
	return data
}

func TestDirectoryEnumerationNeverTreatsChildrenOrMalformedDataAsEmpty(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	children, dots, err := directoryBufferHasChildren(directoryEntryFixture(".", ".."))
	if err != nil || children || dots != 2 {
		t.Fatalf("dot entries rejected: %t %d %v", children, dots, err)
	}
	for _, name := range []string{"master.key", "vault.sqlite", "nonce-marker", "目录"} {
		children, _, err := directoryBufferHasChildren(directoryEntryFixture(".", "..", name))
		if err != nil || !children {
			t.Fatalf("directory containing %q was considered empty", name)
		}
	}
	badOffset := directoryEntryFixture(".", "..")
	binary.LittleEndian.PutUint32(badOffset, 1)
	badName := directoryEntryFixture(".")
	binary.LittleEndian.PutUint32(badName[60:], 8192)
	for _, raw := range [][]byte{nil, make([]byte, 104), badOffset, badName, directoryEntryFixture(".")[:105]} {
		if _, _, err := directoryBufferHasChildren(raw); !errors.Is(err, ErrUnsafe) {
			t.Fatal("malformed enumeration accepted")
		}
	}
}
