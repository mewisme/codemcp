package winprovision

import "testing"

func TestSeparateVirtualServicePrincipals(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	broker := "S-1-5-80-1-2-3-4-5"
	worker := "S-1-5-80-5-4-3-2-1"
	if !separateVirtualServiceSIDs(broker, worker) {
		t.Fatal("distinct service SIDs rejected")
	}
	for name, pair := range map[string][2]string{
		"same principal":         {broker, broker},
		"interactive operator":   {broker, "S-1-5-21-1-2-3-1001"},
		"local system":           {"S-1-5-18", worker},
		"administrators":         {broker, "S-1-5-32-544"},
		"missing subauthority":   {broker, "S-1-5-80-1-2-3-4"},
		"excess subauthority":    {broker, "S-1-5-80-1-2-3-4-5-6"},
		"invalid subauthority":   {broker, "S-1-5-80-1-2-3-4-x"},
		"oversized subauthority": {broker, "S-1-5-80-1-2-3-4-4294967296"},
		"noncanonical decimal":   {broker, "S-1-5-80-01-2-3-4-5"},
	} {
		t.Run(name, func(t *testing.T) {
			if separateVirtualServiceSIDs(pair[0], pair[1]) {
				t.Fatal("nonisolated principal admitted")
			}
		})
	}
}
