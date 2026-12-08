package rtk

import "strings"

// ReplacePlatformForTesting swaps the pinned release metadata for one
// platform and returns a function that restores it. It exists only so tests in
// other packages can drive the real managed installer with a local archive;
// production code never calls it. It is not safe for concurrent use.
func ReplacePlatformForTesting(goos, goarch string, platform Platform) (restore func()) {
	key := strings.TrimSpace(goos) + "/" + strings.TrimSpace(goarch)
	previous, existed := platforms[key]
	platforms[key] = platform
	return func() {
		if existed {
			platforms[key] = previous
			return
		}
		delete(platforms, key)
	}
}
