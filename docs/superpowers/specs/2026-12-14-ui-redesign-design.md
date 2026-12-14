# UI redesign: Midnight theme on server-rendered pages

Date: 2026-12-14
Status: draft, waiting for the owner's approval

## Why

JobAutomate works, but its pages use about 20 lines of browser-default CSS
(`src/web/views.ts:18`). The owner uses it every day and wants it to look and
feel like a finished product before they start relying on it. "Production
type": real libraries, a proper component structure, not a pile of inline
styles.

## What the owner decided

- **Keep server-rendered pages** (Hono). No separate frontend app, no JSON-only
  rewrite. Every form keeps working with a plain POST.
- **Stack (approach 1):** Tailwind CSS v4, Hono JSX components, htmx, Lucide
  icons, a self-hosted Inter font.
- **Look: "D. Midnight"** from the mockups
  (`.superpowers/brainstorm/ui-style/content/visual-style.html`): near-black
  background `#0a0a0f`, panels `#12121b` with a `#23233a` border, sidebar
  `#101018`, a single cyan accent `#22d3ee`, muted text `#8b8ba0`, no blur.
  Status pills: green (applied/done), amber (needs you), grey (skipped),
  red (failed).
- **Many agents build it in parallel** once the shared foundation exists.

## Approaches considered

1. **Tailwind v4 + Hono JSX + htmx + Lucide (picked).** The common production
   stack for server-rendered apps. Full control of the look. JSX escapes text
   by default, which replaces hand-written `escapeHtml` calls.
2. Hand-written CSS design system + Hono JSX + htmx. No CSS build step, but
   more CSS to write and maintain. Dropped: harder to keep consistent across
   many agents.
3. Tailwind + DaisyUI. Fastest, but generic-looking and fights the custom
   theme. Dropped.

A separate React/Vite app was ruled out earlier: it rewrites every page and
breaks the form flows and about 300 page assertions in `tests/web`.

## Goals

- One app shell on every page: a left sidebar (logo, Jobs, Search, Logins,
  Setup, with Lucide icons and the current page highlighted) and a content
  area. On narrow screens the sidebar becomes a top bar.
- A small component library every page uses: page header, card/panel, button
  (primary, secondary, danger), form field (label, input, hint, error),
  textarea, checkbox, select, status pill, notice/warn/error banners, table,
  empty state, icon.
- Every page restyled with those components: Jobs list, Job detail, Search,
  Logins, the password reveal page, Setup.
- Jobs page gets a stats row at the top (counts by state, computed from the
  rows the page already loads, such as new today, applied, needs you). This is
  the one new piece of content, taken from the mockup.
- htmx where a full reload hurts, starting with the "Check Claude Code" button
  on Setup. Every htmx action must still work as a normal form post when
  JavaScript is off.
- Visible focus rings, enough contrast for text on the dark background,
  labels tied to inputs.

## Non-goals

- No light mode now. Colours live in Tailwind theme variables so one can be
  added later.
- No change to routes, form field names, validation, or what the server does.
- No Hono major upgrade (the project stays on Hono 4).
- No new pages and no client-side routing.

## Anti-goals (a failure even if it looks good)

- Anything loaded from another site (CDN fonts, scripts, analytics). The app is
  local and privacy matters.
- Weakening the Content-Security-Policy beyond what is listed below.
- Text the tests and the owner rely on (messages, labels, errors) changing
  wording.
- A secret (token, password, key) ending up in the HTML, a log, or an htmx
  response where it was not before.

## Constraints

- **CSP** (`src/web/app.ts:81`) today blocks all scripts and fonts. It may
  change only to add `'self'` to `style-src` (the built CSS file),
  `script-src 'self'`, `font-src 'self'` and `connect-src 'self'` (htmx sends
  its requests with XHR). No
  `'unsafe-eval'`, no inline scripts. htmx must be configured with
  `allowEval: false` and `includeIndicatorStyles: false` (via a
  `<meta name="htmx-config">` tag).
- All assets (built CSS, htmx, fonts, the small app script if any) are served
  by the app itself from a fixed `/assets/...` path with long cache headers.
  The CSRF and origin guards stay as they are; htmx requests are same-origin
  form posts.
- Tests: the whole suite must pass at the end. Tests should not need the
  built CSS file to exist. Where a test pins old markup (a class name, a tag),
  update the test to the new markup but keep what it checks.
- TypeScript strict, ESM. JSX via `jsxImportSource: "hono/jsx"`, view files
  become `.tsx`.
- Library versions checked on 2026-12-14: tailwindcss and @tailwindcss/cli
  4.3.5, htmx.org 2.0.11, lucide-static 1.91.0, @fontsource-variable/inter
  5.3.2.

## Structure

```
src/web/
  styles/app.css          Tailwind entry: @import "tailwindcss", @theme colours, base layer
  ui/                     shared components (Layout/Shell, Button, Field, Card, Pill, Banner, Table, Icon ...)
  views/                  one .tsx file per page (jobs, job, search, logins, setup)
  assets.ts               serves /assets/* (built CSS, htmx, fonts)
```

- `pnpm build:css` runs the Tailwind CLI into `dist/public/app.css`
  (gitignored). `pnpm start` and `pnpm dev` build it first; `dev` watches it.
- Each `render*` function keeps its current name and signature and still
  returns a full HTML string, so `src/web/app.ts` barely changes.

## Build order

1. **Foundation (one agent, first):** dependencies, tsconfig JSX, Tailwind
   entry and theme, asset route, CSP change, the Shell layout, the component
   library, and moving each page's current code into `views/*.tsx` unchanged
   in content.
2. **Pages (agents in parallel, one file group each):**
   Jobs list + Job detail; Setup; Search + Logins + Reveal.
3. **Review:** one agent checks the whole diff against this document, then
   the full test suite and `tsc --noEmit` run.

## Calls made after the builder check

- **Base:** the uncommitted Claude subscription token work is committed first.
  The redesign then goes on a new branch `feat/ui-redesign`, made from
  `feat/claude-subscription`. That way the Setup page agent starts with the
  token box already in place.
- **htmx Claude Code check:** the server stays as it is (it still answers
  with a redirect to `/setup`). The button uses `hx-post` together with
  `hx-select`/`hx-target` on the check-status panel, so htmx follows the
  redirect and swaps in only that panel from the full page. `app.ts` does not
  change for this.
- **Imports:** `src/web/views.ts` and `src/web/searchViews.ts` stay as
  re-export files, so every current import keeps working (`render*`,
  `escapeHtml`, `foundViaLine`, `portalHelp`, `PORTAL_FALLBACK_HELP`,
  `FREE_BOARDS`, `sourceLabel`). The real code moves to `views/*.tsx`.
  `escapeHtml` stays exported.
- **Tests and escaping:** text a person sees in the browser must stay the
  same. Raw-HTML differences that look the same in the browser are allowed,
  and a test may be updated for them. Examples: `&#39;` vs `'`, attribute
  order, class names, tags. The foundation step makes the suite pass again
  before the page agents start.
- **CSRF/origin guard:** not changed. A test must prove that an htmx-style
  request (same Origin, `HX-Request: true`) passes the guard. If it does not
  pass, that button stays a plain form post. The guard is not loosened.

## Left to the builder

Exact spacing and type sizes, icon choice per item, how the stats row groups
states, which other buttons (beyond the Claude Code check) get htmx, and the
small-screen breakpoint.
