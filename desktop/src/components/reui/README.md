# ReUI components

This directory contains the **82 public `registry:ui` entries** exposed by the ReUI registry at the time of installation, plus the `use-file-upload` hook. They are maintained as **vendored source**, not a runtime dependency or a replacement for CodeMCP's existing shadcn primitives.

## Use

Import a component only when it is needed, for example:

```tsx
import { Stepper, StepperItem } from "@/components/reui/stepper"
```

The registry's supporting source modules (for the cascader, data grid, event calendar, filters, Gantt chart, and code block) are stored alongside their public entry points. The CLI's `--path` option installs these as flat files; their cross-module imports have been normalized accordingly. Existing Desktop UI primitives remain in `@/components/ui` and were not overwritten. ReUI implementations intentionally reuse those existing primitives via their imports.

## Appearance and surfaces

- All components inherit the Desktop shadcn semantic theme from `src/index.css`, including `background`, `card`, `popover`, `border`, typography, radii, and the additional ReUI status tokens (`info`, `success`, `warning`, `invert`, `destructive-foreground`).
- In Canvas presentation mode, actual ReUI panel surfaces and portalled popup surfaces inherit `--desktop-canvas-surface-opacity` and `--desktop-canvas-surface-blur`. The shared CSS selectors use the components' `data-slot` attributes. Avoid applying glass effects to headless controllers, full-screen layout roots, grids, or inputs.
- Component consumers should continue to use semantic tokens rather than hardcoded colors. Desktop presentation state remains the single owner of Canvas surface preferences.
- These components are **available for reuse but not automatically rendered** by Desktop. Importing one into a page is a separate UI decision.

## Future registry additions

The configured `@reui` registry lives in `desktop/components.json` using the `radix-nova` style. Run from the repository root:

```bash
pnpm --dir desktop exec shadcn search @reui --type ui --limit 100
pnpm --dir desktop exec shadcn add @reui/<component> -c desktop -p src/components/reui --dry-run -y
```

For a real installation, remove `--dry-run` **after checking** that it does not overwrite a customized component. The CLI can also install ReUI's `registry:block` demo variants separately, but those are complete page examples rather than shared UI primitives. Bulk-adding every demo would introduce thousands of unused sources and dependencies into the application. Some premium blocks require licensing, and are intentionally not vendored here.

After adding a new ReUI source file, check its aliases (the CLI may flatten nested registry paths), compatibility with the Vite browser runtime, `pnpm --dir desktop typecheck`, `pnpm --dir desktop lint`, and `pnpm --dir desktop build`. Keep Canvas surface selectors synchronized with any newly introduced floating `data-slot` panels.
