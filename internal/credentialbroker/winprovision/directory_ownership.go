package winprovision

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
)

type directoryIdentity struct {
	Volume      uint32 `json:"volume"`
	High        uint32 `json:"file_high"`
	Low         uint32 `json:"file_low"`
	CreatedHigh uint32 `json:"created_high"`
	CreatedLow  uint32 `json:"created_low"`
}

func directoryBufferHasChildren(data []byte) (bool, int, error) {
	const header = 104
	dots := 0
	for offset := 0; ; {
		if offset < 0 || len(data)-offset < header {
			return false, 0, ErrUnsafe
		}
		next := binary.LittleEndian.Uint32(data[offset:])
		length := binary.LittleEndian.Uint32(data[offset+60:])
		if length == 0 || length%2 != 0 || uint64(length) > uint64(len(data)-offset-header) {
			return false, 0, ErrUnsafe
		}
		name := data[offset+header : offset+header+int(length)]
		dot := length == 2 && binary.LittleEndian.Uint16(name) == '.' ||
			length == 4 && binary.LittleEndian.Uint16(name) == '.' && binary.LittleEndian.Uint16(name[2:]) == '.'
		if !dot {
			return true, dots, nil
		}
		dots++
		if next == 0 {
			return false, dots, nil
		}
		if next%8 != 0 || uint64(next) < uint64(header)+uint64(length) || uint64(next) > uint64(len(data)-offset) {
			return false, 0, ErrUnsafe
		}
		offset += int(next)
	}
}

type directoryOwnership struct {
	Version  int               `json:"version"`
	Resource Resource          `json:"resource"`
	Identity directoryIdentity `json:"identity"`
}

func knownProtectedDirectory(r Resource) bool {
	if r.Kind != ProtectedDirectory {
		return false
	}
	resources, _ := (Proposal{Operation: Install}).resources()
	for _, known := range resources {
		if r == known {
			return true
		}
	}
	return false
}

func (id directoryIdentity) valid() bool {
	return id.Volume != 0 && (id.High != 0 || id.Low != 0) && (id.CreatedHigh != 0 || id.CreatedLow != 0)
}

func (id directoryIdentity) token() string {
	if !id.valid() {
		return ""
	}
	body, _ := json.Marshal(id)
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:])
}

func directoryOwnershipName(r Resource, id directoryIdentity) (string, error) {
	if !knownProtectedDirectory(r) || !id.valid() {
		return "", ErrUnsafe
	}
	body, _ := json.Marshal(r)
	sum := sha256.Sum256(body)
	return "directory-owner-" + hex.EncodeToString(sum[:]) + "-" + id.token() + ".json", nil
}

func encodeDirectoryOwnership(r Resource, id directoryIdentity) ([]byte, error) {
	if _, err := directoryOwnershipName(r, id); err != nil {
		return nil, err
	}
	return json.Marshal(directoryOwnership{Version: 1, Resource: r, Identity: id})
}

func decodeDirectoryOwnership(data []byte, r Resource, id directoryIdentity) error {
	if len(data) == 0 || len(data) > 2048 {
		return ErrUnsafe
	}
	var record directoryOwnership
	if json.Unmarshal(data, &record) != nil || record.Version != 1 || record.Resource != r || record.Identity != id {
		return ErrUnsafe
	}
	expected, err := encodeDirectoryOwnership(r, id)
	if err != nil || !bytes.Equal(data, expected) {
		return ErrUnsafe
	}
	return nil
}
