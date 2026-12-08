package codegraph

import "strings"

// ReplaceAssetForTesting swaps the pinned release asset for one platform and
// returns a function that restores it. It exists only so tests in other
// packages can drive the real managed installer with a local archive;
// production code never calls it. It is not safe for concurrent use.
func ReplaceAssetForTesting(goos, goarch string, asset Asset) (restore func()) {
	key := strings.TrimSpace(goos) + "/" + strings.TrimSpace(goarch)
	previous, existed := assets[key]
	assets[key] = asset
	return func() {
		if existed {
			assets[key] = previous
			return
		}
		delete(assets, key)
	}
}
