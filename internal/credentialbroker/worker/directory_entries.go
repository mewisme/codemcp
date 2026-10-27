package worker

import (
	"encoding/binary"
	"strings"
	"unicode/utf16"
)

func decodeWindowsDirectoryNames(data []byte) ([]string, error) {
	const header = 104
	var names []string
	seen := map[string]bool{}
	for offset := 0; ; {
		if len(data)-offset < header {
			return nil, ErrUnsafePath
		}
		next := uint64(binary.LittleEndian.Uint32(data[offset:]))
		length := uint64(binary.LittleEndian.Uint32(data[offset+60:]))
		if length == 0 || length%2 != 0 || length > uint64(len(data)-offset-header) {
			return nil, ErrUnsafePath
		}
		encoded := data[offset+header : offset+header+int(length)]
		units := make([]uint16, len(encoded)/2)
		for i := range units {
			units[i] = binary.LittleEndian.Uint16(encoded[i*2:])
		}
		for i := 0; i < len(units); i++ {
			if units[i] >= 0xd800 && units[i] <= 0xdbff {
				i++
				if i >= len(units) || units[i] < 0xdc00 || units[i] > 0xdfff {
					return nil, ErrUnsafePath
				}
			} else if units[i] >= 0xdc00 && units[i] <= 0xdfff {
				return nil, ErrUnsafePath
			}
		}
		name := string(utf16.Decode(units))
		if strings.ContainsAny(name, "\x00/\\:") || seen[strings.ToLower(name)] {
			return nil, ErrUnsafePath
		}
		seen[strings.ToLower(name)] = true
		names = append(names, name)
		if next == 0 {
			return names, nil
		}
		if next%8 != 0 || next < header+length || next > uint64(len(data)-offset) {
			return nil, ErrUnsafePath
		}
		offset += int(next)
	}
}
