package winprovision

import (
	"strconv"
	"strings"
)

func separateVirtualServiceSIDs(broker, worker string) bool {
	if broker == worker {
		return false
	}
	for _, sid := range []string{broker, worker} {
		parts := strings.Split(sid, "-")
		if len(parts) != 9 || strings.Join(parts[:4], "-") != "S-1-5-80" {
			return false
		}
		for _, part := range parts[4:] {
			value, err := strconv.ParseUint(part, 10, 32)
			if err != nil || strconv.FormatUint(value, 10) != part {
				return false
			}
		}
	}
	return true
}
