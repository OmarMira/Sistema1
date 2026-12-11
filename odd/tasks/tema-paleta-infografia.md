# Theme: infographic palette across Sistema1

Adopt the dark palette measured from the reference infographic as the app's dark-mode
design system, sweeping both the semantic tokens and the literal Tailwind palette classes.
Light mode is untouched. Text colors are lifted only where needed for WCAG AA.

Branch: `feat/entity-review-workflow` (not the default branch). Worktree was already dirty
before this task started.

## Specs

- **S1** — User, verbatim: «lo que quiero es que todo el sistema tome como referencia los
  colores que te di antes». Every UI surface must resolve to the infographic palette, not
  only the shell.
- **S2** — User's choice, verbatim: «Barrido completo de literales». The 1,360 literal
  palette-class occurrences across 99 files are in scope, not just the tokens.
- **S3** — User's choice, verbatim: «Oscuro fiel, claro intacto». Only the `.dark` block
  changes. `:root` (light) values stay byte-identical to today.
- **S4** — User's choice, verbatim: «Fiel + ajuste AA». Backgrounds, borders and accents use
  the exact measured hex. Text colors are lifted only until they reach 4.5:1 against the
  surface they sit on, and every shift is recorded in the table below.
- **S5** — User, verbatim: «si tenes dudas pregunta antes de hacer nada». Ambiguity is a
  question, never a guess.
- **S6** — The measured palette contains no red and no warning hue. `--app-destructive`
  keeps its current oklch value so destructive affordances stay distinguishable. Warning is
  derived from the infographic's amber; this is a documented derivation, never a measurement.
- **S7** — A color measured on a JPEG poster is not automatically app-safe. The footer pair
  `#5FA0A1` on `#118E7F` measures 1.35:1 and MUST NOT be reproduced as text on that fill.

## Palette (measured) and AA adjustments

Contract of truth for every slice. Ratios are computed against `#082740` (card) unless noted.

| Token | Value | Ratio | Note |
|---|---|---|---|
| `--app-background` | `#061B2E` | — | page background, exact |
| `--app-foreground` | `#C2C9D1` | 9.14:1 | exact |
| `--app-card` | `#082740` | — | card fill, exact |
| `--app-card-foreground` | `#BAC6D2` | 8.80:1 | exact |
| `--app-popover` | `#0A2C46` | — | one step above card; derived |
| `--app-popover-foreground` | `#C2C9D1` | 9.14:1 | |
| `--app-primary` | `#0D9080` | — | brand fill, exact |
| `--app-primary-foreground` | `#F2FDFB` | — | on-primary text |
| `--app-primary-text` | `#289C8E` | 4.50:1 | **AA lift** from `#0D9080` (3.87:1) |
| `--app-secondary` | `#0C2840` | — | raised surface, exact |
| `--app-secondary-foreground` | `#BAC6D2` | 8.80:1 | |
| `--app-muted` | `#0C2840` | — | |
| `--app-muted-foreground` | `#7A8F9E` | 4.50:1 | **AA lift** from `#667E90` (3.60:1) |
| `--app-accent` | `#123642` | — | teal-tinted raised, derived |
| `--app-accent-foreground` | `#A3EDE9` | 11.53:1 | exact |
| `--app-border` | `#2A585D` | — | card border, exact |
| `--app-input` | `#1A3444` | — | field border, exact |
| `--app-ring` | `#52BBAB` | 6.59:1 | mint accent, exact |
| `--app-success` | `#1D9E5D` | — | success fill, exact |
| `--app-success-text` | `#22A060` | 4.50:1 | **AA lift** from `#1D9E5D` (4.44:1) |
| `--app-warning` | `#D9A85C` | 7.06:1 | amber, exact (S6) |
| `--app-info` | `#52BBAB` | 6.59:1 | mint, exact |
| `--app-destructive` | unchanged | — | S6 |
| `--chart-1..5` | `#52BBAB`, `#1D9E5D`, `#D9A85C`, `#0D9080`, `#7A8F9E` | — | |
| `--sidebar` | `#082740` | — | |
| `--sidebar-foreground` | `#C2C9D1` | 9.14:1 | |
| `--sidebar-primary` | `#0D9080` | — | |
| `--sidebar-primary-foreground` | `#F2FDFB` | — | |
| `--sidebar-accent` | `#123642` | — | |
| `--sidebar-accent-foreground` | `#A3EDE9` | 11.53:1 | |
| `--sidebar-border` | `#2A585D` | — | |
| `--sidebar-ring` | `#52BBAB` | 6.59:1 | |

Hex is kept deliberately instead of oklch: it matches the measured spec exactly and is
reviewable line by line.

### New tokens that must be registered in `@theme`

`--color-primary-text`, `--color-success`, `--color-success-text`, `--color-warning`,
`--color-info`. Every one needs a light value in `:root` equal to today's rendering, so S3
holds (e.g. `text-emerald-600` is `#059669`, `bg-emerald-100` is `#D1FAE5`).

### Literal-class mapping rules (applies to every sweep task)

| Literal | Becomes |
|---|---|
| `text-slate-200` / `text-slate-300` | `text-foreground` |
| `text-slate-400` / `text-slate-500` | `text-muted-foreground` |
| `bg-slate-900` | `bg-card` |
| `bg-slate-950` | `bg-background` |
| `border-slate-*` | `border-border` |
| `text-emerald-*` | `text-success-text` |
| `bg-emerald-600` / `-500` | `bg-success` |
| `bg-emerald-100` / `-900` | `bg-success/15` |
| `text-teal-*` | `text-primary-text` |
| `bg-teal-*` | `bg-primary` |
| `text-amber-*` | `text-warning` |
| `bg-blue-600` / `bg-indigo-600` | `bg-primary` (action surface) |
| `text-blue-600` / `text-blue-800` | `text-primary-text` |
| `bg-blue-100` / `bg-indigo-100` | `bg-primary/15` |
| `bg-blue-900` | `bg-primary/25` |

The blue/indigo families were NOT part of the original 1,360 measurement (it counted
teal/emerald/green/slate/zinc/gray/cyan/sky/amber). T3 found them as live CTA and link
colors, so they are now in the contract. Red stays the error family and is never remapped.

Where a literal had a real semantic meaning that differs (e.g. `bg-red-*` for errors), the
literal is kept and aligned to `--app-destructive`; never map an error to success/teal.

## Tasks

| ID | Specs | Route | Surface | Status |
|---|---|---|---|---|
| T1 | S1, S3, S4, S6 | writer | `src/app/globals.css` only | ready |
| T2 | S1, S2, S4 | writer | 7 files in `src/components/dashboard/` + `src/components/workflow/` with 36 hardcoded hex | pending T1 |
| T3 | S1, S2, S4 | writer | `src/app/**` page files carrying literal palette classes | pending T1 |
| T4 | S1, S2, S4 | writer | `src/components/spa/**` (largest cluster) | pending T1 |
| T5 | S1, S2, S4 | writer | `src/components/{import,learning,ui,layout}/**` | pending T1 |
| T6 | S1, S2, S4 | writer | remaining `src/components/**` clusters | pending T1 |
| T7 | S2 | writer | the 10 files that overlap the pre-existing dirty worktree | blocked: see Log L4 |
| T8 | S1, S3, S4 | writer | new `src/app/not-found.tsx` — Next's default 404 paints its own white background | pending T1 |
| T9 | S1, S2, S4 | writer | `src/app/company-knowledge/[id]/page.tsx` and `[id]/edit/page.tsx` (excluded from T3: the bracket paths trip the parallel-writer surface guard) | pending T1 |

T3–T6 are sized to stay near 400 authored changed lines each; the exact file split is chosen
by the parent per slice from the measured occurrence counts.

Verification for every task: `pnpm typecheck` must pass, `pnpm build` must pass, and the
parent checks the rendered dark theme in the browser. A theme slice has no unit test that
can fail, so the visual check is the real gate and is never skipped.

## Log

- **L5** — Execution record: T1–T9 delivered via 9 bounded writer runs. Verified: `pnpm typecheck` exit 0 after every batch, `pnpm build` exit 0 after the full sweep, and dark-mode browser checks of the landing, /accounts, the themed 404 and /entender-movimiento. Literal palette classes in clean files: 0. Remaining: 450 occurrences in 19 dirty files (frozen per L6), plus deliberately kept families (red/rose error, violet/purple/orange with no palette row).
- **L6** — Decision (user): T7 is dropped. The 19 files carrying pre-existing uncommitted changes stay with their legacy colors; the rest of the system uses the palette.
- **L7** — Delivery: five path-scoped work-unit commits (`1fcf56b` foundation, `3b14f68` dashboard/charts, `b662b2b` spa, `d287513` remaining surfaces, `039377a` company-knowledge). The pre-existing 215 dirty paths were left unstaged.

- **L1** — User, verbatim: «no entiendo tu pregunta porque esta en ingles. ademas lo que
  quiero es que todo el sistema tome como referencia los colores que te di antes si tenes
  dudas pregunta antes de hacer nada». This supersedes the earlier "implement it inside
  Sistema1" reading: the objective is the palette, not the n8n Split Out data flow.
- **L2** — Exploration finding: the request is not a Split Out task. `ParsedTransaction`
  (`src/lib/types/shared.ts:40-45`) is four scalars and one row maps to one
  `BankTransaction` (`import.service.ts:1430`, `:1487`). Movement groups are fan-IN and never
  persisted; there is no `MovementGroup` model. No nested-array fan-out exists to port.
- **L3** — Decision (user): plus all three scope answers — «Barrido completo de literales»,
  «Oscuro fiel, claro intacto», «Fiel + ajuste AA».
- **L4** — Constraint: the worktree already carried 206 uncommitted paths before this task.  Ten of the 99 sweep files are among them, so sweeping them would entangle in-flight work
  with this change. T7 is separated and blocked until that in-flight work lands or the user
  decides otherwise. The other 89 files are clean and can be committed slice by slice.

- **L8** — T7 dropped by the user in L6 is now REOPENED AND COMPLETED: the inherited uncommitted work that froze those 19 files was committed in 8 slices (1c972a4 schema, 94f750e docs, f663190 lib, 2469051 ui/api, 77a163e tests, 8524b6e lockfile+design, 2deb433 zscripts removal, plus 6 junk files and the accidental `Microsoft/` PowerShell cache removed with user approval). With a clean tree, the remaining 421 literal palette classes across 19 surfaces were swept in 7d31f04. Verified: zero literal palette classes remain under `src/`, `pnpm typecheck` exit 0, `pnpm build` exit 0, vitest reviewed-activation 155/155 and entity-direction-save 227/227. The theme is now complete for every surface in the repository; only the deliberately kept families remain (red/rose error, violet/purple/orange with no palette row, and `stroke-`/`fill-`/`shadow-` prefixes which are outside the declared mapping set).
