package screenshot

import (
	"context"
	"errors"
	"fmt"
)

// macOS window/displays discovery uses CoreGraphics. Swift is an optional
// command line tool; native screencapture remains available without it.
const macWindowListSwift = `
import Foundation
import CoreGraphics
let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String:Any]] ?? []
var results = [[String:String]]()
for item in list {
    guard let number = item[kCGWindowNumber as String] as? Int, number > 0 else { continue }
    let title = item[kCGWindowName as String] as? String ?? ""
    let owner = item[kCGWindowOwnerName as String] as? String ?? ""
    let label = !title.isEmpty ? title : (owner.isEmpty ? "Window" : owner)
    results.append(["id": String(number), "name": label])
    if results.count >= 128 { break }
}
let data = try JSONSerialization.data(withJSONObject: results)
print(String(data: data, encoding: .utf8) ?? "[]")
`

const macDisplaysSwift = `
import Foundation
import CoreGraphics
var displays = [CGDirectDisplayID](repeating: 0, count: 32)
var count: UInt32 = 0
guard CGGetActiveDisplayList(32, &displays, &count) == .success else { exit(2) }
var results = [[String:String]]()
for index in 0..<Int(count) {
    results.append(["id": String(index + 1), "name": "Display " + String(index + 1)])
}
let data = try JSONSerialization.data(withJSONObject: results)
print(String(data: data, encoding: .utf8) ?? "[]")
`

func macList(ctx context.Context, target string) ([]Target, error) {
	if !exists("swift") {
		return nil, fmt.Errorf("macOS target discovery requires Swift command-line tools: %w", ErrUnsupported)
	}
	script := macWindowListSwift
	if target == "monitor" {
		script = macDisplaysSwift
	} else if target != "window" {
		return nil, ErrUnsupported
	}
	raw, err := execute(ctx, "swift", "-e", script)
	if err != nil {
		return nil, fmt.Errorf("macOS target discovery unavailable: %w", err)
	}
	return decodeTargets(raw, target)
}

func macRaiseWindow(ctx context.Context, id uint64) error {
	if id == 0 {
		return errors.New("invalid macOS window ID")
	}
	if !exists("swift") {
		return fmt.Errorf("macOS app activation requires Swift command-line tools: %w", ErrUnsupported)
	}
	script := fmt.Sprintf(`
import Foundation
import AppKit
import CoreGraphics
let windows = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String:Any]] ?? []
guard let target = windows.first(where: { ($0[kCGWindowNumber as String] as? Int) == %d }),
      let pidNumber = target[kCGWindowOwnerPID as String] as? Int,
      let app = NSRunningApplication(processIdentifier: pid_t(pidNumber)),
      app.activate(options: [.activateIgnoringOtherApps]) else { exit(3) }
`, id)
	if _, err := execute(ctx, "swift", "-e", script); err != nil {
		return fmt.Errorf("could not activate target macOS app (check Accessibility/Automation permissions): %w", err)
	}
	// The exact window is still captured using screencapture -l. Activation
	// may only foreground the owning app, not a particular window.
	return nil
}
