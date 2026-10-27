package worker

import (
	"encoding/binary"
	"slices"
	"testing"
	"unicode/utf16"
)

func windowsDirectoryEntries(names ...string) []byte {
	var data []byte
	for i, name := range names {
		encoded := utf16.Encode([]rune(name))
		size := 104 + len(encoded)*2
		if i < len(names)-1 {
			size = (size + 7) &^ 7
		}
		entry := make([]byte, size)
		if i < len(names)-1 {
			binary.LittleEndian.PutUint32(entry, uint32(size))
		}
		binary.LittleEndian.PutUint32(entry[60:], uint32(len(encoded)*2))
		for i, unit := range encoded {
			binary.LittleEndian.PutUint16(entry[104+i*2:], unit)
		}
		data = append(data, entry...)
	}
	return data
}

func TestWindowsDirectoryEntriesPreserveNamesAndBounds(t *testing.T) {
	names := []string{".", "..", "home", "AppData", "工具", "🙂"}
	data := windowsDirectoryEntries(names...)
	got, err := decodeWindowsDirectoryNames(data)
	if err != nil || !slices.Equal(got, names) {
		t.Fatalf("directory entries: names=%q error=%v", got, err)
	}
	for _, size := range []int{0, 1, 103, len(data) - 1} {
		if _, err := decodeWindowsDirectoryNames(data[:size]); err == nil {
			t.Fatalf("truncated directory entries accepted at %d", size)
		}
	}
	for _, names := range [][]string{{"home", "HOME"}, {"bad/name"}, {"bad\\name"}, {"name:stream"}, {"bad\x00name"}} {
		if _, err := decodeWindowsDirectoryNames(windowsDirectoryEntries(names...)); err == nil {
			t.Fatalf("unsafe directory names accepted: %q", names)
		}
	}
	for _, edit := range []func([]byte){
		func(b []byte) { binary.LittleEndian.PutUint32(b, 1) },
		func(b []byte) { binary.LittleEndian.PutUint32(b, 8) },
		func(b []byte) { binary.LittleEndian.PutUint32(b, 0xfffffff8) },
		func(b []byte) { binary.LittleEndian.PutUint32(b[60:], 1) },
		func(b []byte) { binary.LittleEndian.PutUint32(b[60:], 0xfffffffe) },
		func(b []byte) { binary.LittleEndian.PutUint16(b[104:], 0xd800) },
		func(b []byte) { binary.LittleEndian.PutUint16(b[104:], 0xdc00) },
	} {
		changed := slices.Clone(data)
		edit(changed)
		if _, err := decodeWindowsDirectoryNames(changed); err == nil {
			t.Fatal("malformed directory entry accepted")
		}
	}
}
