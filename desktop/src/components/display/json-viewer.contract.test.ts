import { describe, expect, it } from "vitest"

const sourceFiles = import.meta.glob<string>("/src/**/*.tsx", {
  query: "?raw",
  import: "default",
  eager: true,
})

describe("Desktop JSON rendering contract", () => {
  it("uses the shared JsonViewer instead of local JSON tree renderers or stringified JSX blocks", () => {
    expect(Object.keys(sourceFiles).length).toBeGreaterThan(100)
    const violations: string[] = []
    for (const [name, source] of Object.entries(sourceFiles)) {
      if (name.includes(".test.")) continue
      if (source.includes("@uiw/react-json-view"))
        violations.push(name + ": custom tree")
      if (
        /<pre\b[^>]*>\s*(?:<code\b[^>]*>\s*)?\{JSON\.stringify\s*\(/.test(
          source
        )
      ) {
        violations.push(name + ": inline JSON.stringify")
      }
    }
    expect(violations).toEqual([])
  })

  it("renders every JSON view through Tree and Raw in the shared component", () => {
    const source = Object.entries(sourceFiles).find(([file]) =>
      file.endsWith("/components/display/json-viewer.tsx")
    )?.[1]
    expect(source).toContain('value="tree"')
    expect(source).toContain('value="raw"')
    expect(source).not.toContain("showModes")
    for (const path of [
      "desktop/operator/activity/event-detail.tsx",
      "desktop/operator/approvals/index.tsx",
      "desktop/operator/runtime.tsx",
      "desktop/workspace-management/details.tsx",
      "components/approvals/request-approval-host.tsx",
      "features/approvals/pages/requests.tsx",
    ]) {
      const consumer = Object.entries(sourceFiles).find(([file]) =>
        file.endsWith(path)
      )?.[1]
      expect(consumer, path).toContain("<JsonViewer")
    }
  })
})
