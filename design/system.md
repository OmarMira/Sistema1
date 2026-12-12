# AccountExpress design system

Synced from `src/app/globals.css` and `tailwind.config.ts`. The active CSS uses OKLCH `--app-*` tokens; the Tailwind config also contains legacy HSL mappings. The prototype follows the active CSS, without changing application source.

## Colors

The light palette lives in `:root` of `src/app/globals.css` and is the untouched baseline. The dark palette is declared under `.dark` in the same file and uses the measured hex values below; those hexes are the theme, not an approximation of it. `@theme` maps each `--app-*` token to a Tailwind colour name, so `bg-background`, `text-foreground`, `border-border` and `text-app-primary-text` resolve through the active mode.

Token | Light | Dark | Usage
--- | --- | --- | ---
--app-background |  oklch(1 0 0) |  #061B2E | page background
--app-foreground |  oklch(0.145 0 0) |  #C2C9D1 | foreground
--app-card |  oklch(1 0 0) |  #082740 | card
--app-card-foreground |  oklch(0.145 0 0) |  #BAC6D2 | text on card
--app-popover |  oklch(1 0 0) |  #0A2C46 | popover
--app-popover-foreground |  oklch(0.145 0 0) |  #C2C9D1 | text on popover
--app-primary |  oklch(0.51 0.12 180) |  #0D9080 | primary / brand teal
--app-primary-foreground |  oklch(0.985 0 0) |  #F2FDFB | text on primary
--app-primary-text |  #0D9488 |  #289C8E | teal text on a surface (`text-app-primary-text`)
--app-secondary |  oklch(0.97 0 0) |  #0C2840 | secondary surface
--app-secondary-foreground |  oklch(0.205 0 0) |  #BAC6D2 | text on secondary
--app-muted |  oklch(0.97 0 0) |  #0C2840 | muted surface
--app-muted-foreground |  oklch(0.556 0 0) |  #7A8F9E | muted text
--app-accent |  oklch(0.97 0.005 180) |  #123642 | accent surface
--app-accent-foreground |  oklch(0.205 0 0) |  #A3EDE9 | pale mint text on accent
--app-border |  oklch(0.922 0 0) |  #2A585D | border
--app-input |  oklch(0.922 0 0) |  #1A3444 | input border
--app-ring |  oklch(0.51 0.12 180) |  #52BBAB | ring / focus (mint)
--app-destructive |  oklch(0.577 0.245 27.325) |  oklch(0.704 0.191 22.216) | destructive; error family, see exceptions
--app-success |  #059669 |  #1D9E5D | success surface
--app-success-text |  #059669 |  #22A060 | success text (`text-app-success-text`)
--app-warning |  #B45309 |  #D9A85C | warning
--app-info |  #0D9488 |  #52BBAB | info (mint)
--app-inverse |  #082740 |  #082740 | mode-invariant dark surface (`bg-inverse`, e.g. modals)
--app-inverse-foreground |  #C2C9D1 |  #C2C9D1 | text on inverse surface
--app-inverse-muted-foreground |  #7A8F9E |  #7A8F9E | muted text on inverse surface
--app-inverse-border |  #2A585D |  #2A585D | border on inverse surface

The `--app-inverse*` family is identical in `:root` and `.dark` on purpose: those surfaces stay dark in both modes and must not flip with the theme.

### Use semantic tokens, never palette classes

Components reference tokens — `bg-background`, `bg-card`, `text-foreground`, `text-muted-foreground`, `border-border`, `bg-primary`, `text-app-primary-text`, `text-app-success-text`, `bg-inverse` — and never literal Tailwind palette classes such as `bg-slate-900` or `text-teal-300`. A literal class carries a fixed colour, so it cannot follow the theme: it stays light-mode-looking under `.dark` and breaks contrast. The dark palette was bound by sweeping exactly those literals onto tokens, so a new literal silently reintroduces the bug the sweep removed.

### Deliberate literal exceptions

These are intentional, not oversights; do not "fix" them into tokens without a design decision:

- Red/rose error family (`text-red-*`, `bg-rose-*`, `border-red-*`, …): error states are semantic reds independent of the teal brand palette.
- Violet/purple/orange accents: identity accents for distinct surfaces and entity types (AI, structure, alerts).
- `stroke-`/`fill-`/`shadow-` prefixed classes (`stroke-emerald-500`, `fill-zinc-300`, `shadow-indigo-500/20`, …): SVG outlines, diagram fills and glow shadows, not surface colours.
- Paired-`dark:` accent palettes in `src/lib/constants/account-tree.ts` and `src/lib/types/reports.ts` (58 literals, e.g. `bg-teal-600 dark:bg-teal-500`, `bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400`): the account-tree and report-badge accent data. Both modes are written explicitly, so each renders correctly in its own mode. This is intentional accent data, not an oversight.

### Measured state of the palette literals

Nineteen literals across six components were genuine defects and are fixed on `fix/palette-final`: `FinancialAssistantPanel.tsx` (1), `FinancialDashboard.tsx` (7), `SuggestionConfidence.tsx` (1), `OnboardingWizard.tsx` (4), `PolicyDecisionCard.tsx` (2) and `AiConfigTab.tsx` (3). They were state colours that did not follow the theme — `bg-green-50` and `bg-yellow-50` are almost white, so they glared in dark mode — and now use `success`, `success-text`, `warning` and `info`, with tints expressed as opacity (`bg-success/10`, `bg-warning/15`). A fresh sweep of `src/**/*.tsx` finds 0 of these literals.

The 58 literals that remain under `src/**/*.ts` are the paired-`dark:` accent palettes listed above, not the same defect; every one carries its `dark:` counterpart.

Governing rule: a palette literal is acceptable only when it carries an explicit `dark:` counterpart; otherwise it must be a semantic token.

### Adding a colour

1. Add or reuse a token in `src/app/globals.css` for both `:root` (light baseline) and `.dark` (measured dark value); keep the pair together so neither mode is forgotten.
2. Expose it in `@theme` as `--color-<name>: var(--app-<name>)` when a Tailwind utility is needed.
3. Reference the token from components (`bg-<name>`, `text-<name>`, `border-<name>`). Never hardcode a hex or a palette class in a component.

## Typography
Application: Geist Sans / Geist Mono variables (`src/app/globals.css`). Standalone artboards: system-ui fallback; no remote fonts. Header size 18px, primary heading 24px, body 14px, supporting copy 12px follow `src/components/spa/BootstrapPage.tsx`.

## Layout and components
- Spacing: 4, 8, 16, 24, 48px from BootstrapPage Tailwind spacing utilities. Header height: 56px.
- Radius: 0.625rem base, minus 4px small, minus 2px medium, plus 4px extra large (`src/app/globals.css`).
- No custom shadow token recorded; prefer borders for this prototype. Shadows that do exist are one of the literal exceptions above.
- Header: AE badge, product name, language selector then theme toggle (`BootstrapPage.tsx`). Languages: Spanish (Mexico) and English (US), from `LanguageSelector.tsx`. Dark theme shows sun; light theme shows moon (`ThemeToggle.tsx`).
- Preview must identify simulated actions and must not claim database setup or email delivery. No authenticated-user avatar before registration.
