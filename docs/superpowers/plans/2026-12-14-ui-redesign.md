# UI Redesign (Midnight) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restyle every server-rendered page of JobAutomate in the "Midnight" dark theme. Use Tailwind v4, Hono JSX components, htmx and Lucide icons. Routes, form fields and user-facing wording stay the same.

**Architecture:**
1. A foundation goes in first: build tooling, an `/assets/*` route, a CSP update, a JSX component kit with an app shell, and the old string views split into per-page files with no change in behaviour.
2. Three page groups are then converted to JSX and restyled in parallel. Each one owns its own files.
3. A final task reviews the whole branch.

**Tech Stack:** Node 24, TypeScript strict ESM, Hono 4 (`hono/jsx`), Tailwind CSS 4.3.5 (`@tailwindcss/cli`), htmx.org 2.0.11, lucide-static 1.91.0, @fontsource-variable/inter 5.3.2, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-14-ui-redesign-design.md`

## Global Constraints

### Branch and commands
- Work on branch `feat/ui-redesign`. Never create a git worktree. Commit only if the owner has allowed commits for this run.
- Windows: use the PowerShell tool, not Bash.
- Do not prefix commands with `rtk`, because it breaks vitest.
- Tests: `node node_modules/vitest/vitest.mjs run <path>`.
- Typecheck: `node node_modules/typescript/bin/tsc --noEmit`.
- Never run lint.

### What must not change
- No changes to routes, form field `name`s, validation, redirects or server behaviour, except where a task says so.
- Any text a person sees in the browser must stay word-for-word the same: labels, messages, errors, hints, headings, button text. New text is allowed only for the stats row, the nav labels and icon `aria-label`s.

### Security
- Nothing may load from another host: no CDN, no Google Fonts, no analytics.
- No inline `<script>` and no `on*=` attributes.
- htmx config goes in `<meta name="htmx-config" content='{"allowEval":false,"includeIndicatorStyles":false,"selfRequestsOnly":true}'>`.
- The CSP becomes exactly:
  `default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`
- The CSRF/origin guard in `src/web/app.ts` must not change.
- A secret (API key, app password, token, vault password) must never be written into HTML where it is not written today.

### Midnight colours
Tailwind `@theme` names → values:
- Backgrounds: `bg` #0a0a0f, `panel` #12121b, `sidebar` #101018, `raised` #1b1b28
- Borders: `line` #23233a, `line-soft` #1d1d2b
- Text: `text` #e7e7ee, `muted` #8b8ba0
- Accent: `accent` #22d3ee, `accent-ink` #04121a
- Status pairs (background / text):
  - `ok` #052e1f / #4ade80
  - `warn` #2e2205 / #facc15
  - `danger` #2d0a0f / #f87171
  - `neutral` #1b1b28 / #8888aa

Font: `--font-sans: "Inter Variable", system-ui, sans-serif`.

### Markup conventions
- Keep the legacy class names `error`, `notice`, `warn`, `errbox`, `hint`, `state`, `question`, `shot` on the elements that play those roles, next to the Tailwind classes. Tests and the browser extension look for them.
- Accessibility: every input has a `<label for>` or `aria-label`. Focus rings are visible (`focus-visible:ring-2 ring-accent`). Icon-only controls have an `aria-label`.

## Review Focus

1. **JavaScript is off or htmx fails to load.** Every button and form still works as a normal POST with a full page load. Tested in Task 5.
2. **A fresh checkout with no CSS built.** Pages still render. `/assets/app.css` answers 404 with `Styles not built. Run pnpm build:css.` Tests never need the built file. Tested in Task 1.
3. **Job titles or company names with HTML in them** (`<script>`, quotes, `&`). JSX must escape them. Tested in Task 4.
4. **A saved secret on the Setup page after the JSX conversion.** The saved app password, API key and subscription tokens never appear in the page HTML. Tested in Task 5.
5. **Any page with an inline script.** CSP would block it silently, so a button would just do nothing. Tested in Task 2 for every page through the layout test, and again in Task 7.

---

### Task 1: Tooling, assets route, CSP

**Files:**
- Modify: `package.json`, `tsconfig.json`, `vitest.config.ts`, `src/web/app.ts:80-88` (CSP only) and where routes are mounted (one `mountAssets(app)` call)
- Create: `src/web/styles/app.css`, `src/web/assets.ts`
- Test: `tests/web/assets.test.ts`

**Interfaces:**
- Produces:
  - `ASSET_URLS = { css: "/assets/app.css", htmx: "/assets/htmx.min.js", font: "/assets/inter.woff2" } as const`
  - `mountAssets(app: Hono, opts?: { cssFile?: string }): void`
  - `DEFAULT_CSS_FILE: string`, which is `<repo>/dist/public/app.css`, resolved from `import.meta.url`
  - Tailwind theme names from Global Constraints, usable as `bg-panel`, `text-muted`, `border-line` and so on.

- [ ] **Step 1: Install dependencies.**
  - `pnpm add htmx.org@2.0.11 lucide-static@1.91.0 @fontsource-variable/inter@5.3.2`
  - `pnpm add -D tailwindcss@4.3.5 @tailwindcss/cli@4.3.5`
- [ ] **Step 2: Update the config files.**
  - tsconfig: add `"jsx": "react-jsx"` and `"jsxImportSource": "hono/jsx"`.
  - vitest include: `["tests/**/*.test.ts", "tests/**/*.test.tsx"]`.
  - package.json scripts:
    - `"build:css": "tailwindcss -i src/web/styles/app.css -o dist/public/app.css --minify"`
    - `"prestart": "pnpm build:css"`
    - `"dev"`: run the existing dev command and `tailwindcss ... --watch` together. Use `node --run` or a small `scripts/dev.mjs` that spawns both. Add no new dependency for this.
- [ ] **Step 3: Write `src/web/styles/app.css`.**
  - It contains `@import "tailwindcss";`, an `@theme` with the colours and font from Global Constraints, and an `@font-face` for `"Inter Variable"` with `src: url("/assets/inter.woff2") format("woff2")` and `font-weight: 100 900`.
  - Base layer: `body` uses bg and text with font-sans; set `color-scheme: dark`.
- [ ] **Step 4: Write the failing tests in `tests/web/assets.test.ts`.** Build the app with the same helper `tests/web/app.test.ts` uses.
  - `serves the built css`: point at a temp css file with `mountAssets(app, { cssFile })`. GET `/assets/app.css` → 200, content-type `text/css; charset=utf-8`, and the body equals the file.
  - `missing css answers 404 with a hint`: point at a missing file → 404, body `Styles not built. Run pnpm build:css.`
  - `serves htmx and the font`: `/assets/htmx.min.js` → 200 with `text/javascript; charset=utf-8`. `/assets/inter.woff2` → 200 with `font/woff2`.
  - `unknown asset is 404`: GET `/assets/../package.json` → 404, and also GET `/assets/nope.js` → 404.
  - `CSP is the new policy`: GET `/jobs`. The `content-security-policy` header equals the exact string from Global Constraints.
- [ ] **Step 5: Run the tests.** `node node_modules/vitest/vitest.mjs run tests/web/assets.test.ts` → FAIL.
- [ ] **Step 6: Implement `src/web/assets.ts`.**
  - Fixed map from URL to file, no path joining from the request:
    - htmx: `createRequire(import.meta.url).resolve("htmx.org/dist/htmx.min.js")`
    - font: `@fontsource-variable/inter/files/inter-latin-wght-normal.woff2`
    - css: `opts.cssFile ?? DEFAULT_CSS_FILE`
  - Cache-Control: `no-cache` for the CSS and `public, max-age=604800` for the rest.
  - Mount it in `createApp` before the page routes. Update the CSP string.
- [ ] **Step 7: Run the tests again.**
  - Run `tests/web` → all PASS. Any old CSP assertion should be updated to the new exact string.
  - Run `pnpm build:css` → `dist/public/app.css` exists.
  - Run tsc → exit 0.
- [ ] **Step 8: Commit** (if allowed): `feat(ui): add tailwind, assets route and csp for scripts`

### Task 2: Component kit and app shell

**Files:**
- Create: `src/web/ui/document.tsx`, `src/web/ui/shell.tsx`, `src/web/ui/components.tsx`, `src/web/ui/icons.ts`
- Modify: `src/web/views.ts:18-48` (`CSS` and `layout`)
- Test: `tests/web/ui.test.tsx`

**Interfaces:**
- Consumes: `ASSET_URLS` (Task 1).
- Produces:
  - In `document.tsx`:
    - `renderDocument(node: JSX.Element): string`. It returns `"<!doctype html>" + node.toString()`. Throw if `toString()` gives a Promise, because components must stay sync.
  - In `shell.tsx`:
    - `type NavKey = "jobs" | "search" | "logins" | "setup"`
    - `Shell(props: { title: string; active?: NavKey; children: Child }): JSX.Element`
    - The `<head>` holds the charset and viewport tags, `<title>{title} - JobAutomate</title>`, the css `<link>`, the htmx-config meta, and `<script src="/assets/htmx.min.js" defer>`.
    - Sidebar: the logo `JobAutomate`, then nav links Jobs `/jobs`, Search `/search`, Logins `/logins`, Setup `/setup`, each with an icon. The active link gets `aria-current="page"`.
    - Below `md` the sidebar turns into a top bar.
    - Content goes in `<main>`.
  - In `views.ts`:
    - `layout(title: string, body: string, active?: NavKey): string`. Same name, plus a third optional argument. It renders `Shell` with `raw(body)`. Old string pages keep working inside the new shell.
    - The `CSS` constant is deleted.
  - In `components.tsx`, all sync:
    - `PageHeader({ title, subtitle?, actions? })`
    - `Card({ title?, children, class? })`
    - `Button({ variant?: "primary" | "secondary" | "danger" | "ghost", type?, form?, name?, value?, icon?, children, ...htmx attrs })`
    - `LinkButton({ href, variant?, children })`
    - `Field({ id, label, hint?, error?, children })`. It renders the label, then the control, then `<div class="hint ...">` and `<div class="error ...">` when those are given.
    - `TextInput({ id, name, value?, type?, ...rest })`
    - `TextArea({ id?, name, value?, ...rest })`
    - `Checkbox({ name, checked?, children })`
    - `Pill({ tone: "ok" | "warn" | "danger" | "neutral", children })`
    - `Banner({ tone: "notice" | "warn" | "error", children })`. It adds the legacy classes `notice`, `warn` or `errbox`.
    - `Table({ head: string[], children })`
    - `EmptyState({ icon?, title, children? })`
    - `Stat({ label, value })`
  - In `icons.ts`:
    - `type IconName = "jobs" | "search" | "logins" | "setup" | "plus" | "check" | "alert" | "external" | "trash" | "refresh" | "upload" | "eye" | "logo"`
    - `Icon({ name: IconName, label?: string, class?: string }): JSX.Element`
    - Each name maps to a named SVG string from `lucide-static`, injected with `raw`. Add `aria-hidden="true"` unless `label` is given.

- [ ] **Step 1: Write the failing tests in `tests/web/ui.test.tsx`.**
  - `shell links only same-origin assets`: the output of `renderDocument(<Shell title="Jobs" active="jobs">x</Shell>)`
    - starts with `<!doctype html>`
    - contains `href="/assets/app.css"` and `src="/assets/htmx.min.js"`
    - contains no `http://` or `https://`
    - has no `<script>` without `src`
    - contains no `on[a-z]+=`
  - `active nav item is marked`: the Jobs link has `aria-current="page"` and the others do not.
  - `title escapes`: with `title="<b>x</b>"`, the output contains `&lt;b&gt;x&lt;/b&gt; - JobAutomate`.
  - `Banner keeps legacy class`: `<Banner tone="error">m</Banner>` contains `errbox`.
  - `Field shows error with legacy class`: the output contains `class="error` and the message text.
  - `layout still wraps a string body`: `layout("Logins", "<p>hi</p>", "logins")` contains `<p>hi</p>` and `aria-current="page"`.
- [ ] **Step 2: Run the tests.** They FAIL.
- [ ] **Step 3: Implement the four ui files and the new `layout`.** Use Tailwind classes from the theme. The look must match mockup D in `.superpowers/brainstorm/ui-style/content/visual-style.html`:
  - sidebar `bg-sidebar border-r border-line`
  - active item `bg-raised text-white` with a 2px inset accent bar
  - panels `bg-panel border border-line rounded-xl`
  - primary button `bg-accent text-accent-ink`
- [ ] **Step 4: Run all tests.** `node node_modules/vitest/vitest.mjs run tests/web` → PASS. Update any old test that pinned the removed inline `<style>` or `<nav>`. Then run tsc.
- [ ] **Step 5: Commit** (if allowed): `feat(ui): add midnight shell and component kit`

### Task 3: Split views into per-page files (no behaviour change)

**Files:**
- Create:
  - `src/web/views/shared.ts`: `escapeHtml`, `fieldError`, `rowErrors`, `textInput`, `cell`, `safeLink`, `blankLink`
  - `src/web/views/setup.ts`: `SetupView`, `AI_CHOICE_TEXT`, `PORTAL_RISK_TEXT`, `renderSetup` and its private sections
  - `src/web/views/logins.ts`: `LoginsView`, `renderLogins`, `renderReveal`
  - `src/web/views/jobs.ts`: `JobSummary`, `FoundVia`, `foundViaLine`, `renderJobs`
  - `src/web/views/job.ts`: `renderJob`, `portalHelp`, `PORTAL_FALLBACK_HELP`, `PortalWait`, `PortalHandoff` and their helpers
  - `src/web/views/search.ts`: the contents of `searchViews.ts`
- Modify:
  - `src/web/views.ts`: it becomes `layout` plus `export * from "./views/..."` for every file above.
  - `src/web/searchViews.ts`: it becomes `export * from "./views/search.js"`.

**Interfaces:**
- Produces: every symbol listed is importable from `./views.js` and `./searchViews.js` exactly as today. Each page file calls `layout(title, body, <its NavKey>)`.

- [ ] **Step 1: Move the code.** Cut and paste only. The one change: each `layout(...)` call gets its NavKey ("setup", "logins", "jobs" for both jobs and job, "search").
- [ ] **Step 2: Run tests.** `node node_modules/vitest/vitest.mjs run` (full suite) gives the same pass count as before Task 3. tsc exit 0.
- [ ] **Step 3: Commit** (if allowed): `refactor(ui): split views into per-page files`

> Tasks 4, 5 and 6 run in parallel after Task 3. Each owns only the files listed for it.
> In `tests/web/app.test.ts`, each task edits only the `describe` blocks for its own pages. Use the Edit tool, never rewrite the whole file.
> Each task runs only its own tests while working. The full suite runs in Task 7.

### Task 4: Jobs list and Job detail

**Files:**
- Replace: `src/web/views/jobs.ts` → `jobs.tsx`, `src/web/views/job.ts` → `job.tsx`. Update the re-export paths in `src/web/views.ts`.
- Test: `tests/web/app.test.ts` (jobs and job describe blocks), `tests/web/portalUi.test.ts`, and the new `tests/web/jobsView.test.tsx`

**Interfaces:**
- Consumes: Task 2 components, `Shell`, `renderDocument`.
- Produces: the same exports and signatures as Task 3, now in `.tsx`.

- [ ] **Step 1: Write the failing tests in `tests/web/jobsView.test.tsx`.**
  - `stats row counts states`: `renderJobs` with jobs in states applied ×2, needs-you ×1 and skipped ×1 shows a Stat for each group with those numbers.
    - Group the existing job states into: New, In progress, Needs you, Applied, Skipped/failed.
    - Write the mapping as one exported `STAT_GROUPS: Record<string, string>` in `jobs.tsx` so the tests and the page agree.
  - `job title with html is escaped`: a job titled `<script>alert(1)</script> & "Co"` renders as `&lt;script&gt;alert(1)&lt;/script&gt; &amp;` and has no raw `<script>alert`.
  - `empty list shows the empty state`: no jobs → the existing empty-list text, if any. Otherwise add `No jobs yet`.
- [ ] **Step 2: Run the tests.** They FAIL.
- [ ] **Step 3: Rewrite both pages in JSX with the kit.**
  - Jobs list: a PageHeader with the existing add-job form, the stats row, then jobs as table rows. Each row shows the fit score, title, company, and a status Pill using the same tone mapping as `STAT_GROUPS`.
  - Job detail: cards for the summary, triage, applications, questions/answers and screenshots.
  - The existing forms (answer, retry, done, retry-form, retry-portal) keep the same action, method and field names.
  - Write no `escapeHtml` calls in JSX. Use `raw` only for HTML that was already trusted before.
- [ ] **Step 4: Run tests.** `tests/web/jobsView.test.tsx`, `tests/web/app.test.ts`, `tests/web/portalUi.test.ts` → PASS. Only markup assertions may be updated, never wording. Then run tsc.
- [ ] **Step 5: Commit** (if allowed): `feat(ui): midnight jobs and job pages`

### Task 5: Setup page and htmx Claude Code check

**Files:**
- Replace: `src/web/views/setup.ts` → `setup.tsx`. Update the re-export path.
- Test: `tests/web/app.test.ts` (setup describe blocks), new `tests/web/setupView.test.tsx`

**Interfaces:**
- Consumes: Task 2 components.
- Produces: the same exports as before, plus a check-status panel with `id="claude-check-status"`.

- [ ] **Step 1: Write the failing tests.**
  - `check button works without js`: the button keeps `form="claude-check-form"`, and that form keeps `method="post" action="/setup/check-claude-code"`.
  - `check button is htmx-enhanced`: the button has `hx-post="/setup/check-claude-code"`, `hx-target="#claude-check-status"`, `hx-select="#claude-check-status"` and `hx-swap="outerHTML"`.
  - `htmx request passes the csrf guard`: a POST to `/setup/check-claude-code` with `origin: http://<HOST>` and `hx-request: true` does not answer 403. In app.test.ts, use the existing host constant.
  - `saved secrets are never in the page`: save secrets with app password `pw-SECRET-1`, API key `sk-ant-api-SECRET-2` and subscription token `sk-ant-oat01-SECRET-3`. Then GET `/setup` and check the HTML contains none of the three.
- [ ] **Step 2: Run the tests.** They FAIL.
- [ ] **Step 3: Rewrite Setup in JSX.**
  - Each fieldset becomes a Card with its legend as the title: Claude, Accounts, Telegram, Extension, Profile, Education, Experience, Common answers, Settings, Portal, Resumes.
  - Education and experience rows use a responsive grid.
  - The Save button stays inside the main form.
  - A sticky save bar at the bottom of the main form is fine.
  - Keep every `name`, `id`, `form=` link and all the text.
- [ ] **Step 4: Run tests.** setup tests and `tests/web/app.test.ts` → PASS. Then run tsc.
- [ ] **Step 5: Commit** (if allowed): `feat(ui): midnight setup page with htmx claude check`

### Task 6: Search, Logins and Reveal

**Files:**
- Replace: `src/web/views/search.ts` → `search.tsx`, `src/web/views/logins.ts` → `logins.tsx`. Update the re-export paths.
- Test: `tests/web/search.test.ts`, `tests/web/app.test.ts` (logins and reveal describe blocks), new `tests/web/loginsView.test.tsx`

**Interfaces:**
- Consumes: Task 2 components.
- Produces: the same exports as before.

- [ ] **Step 1: Write the failing test.** `reveal page is not cached and shows the password only once`:
  - `renderReveal({host, username, password: "p<w>"})` contains `p&lt;w&gt;` exactly once.
  - The route response for `/logins/reveal` keeps whatever `Cache-Control` header it has today. Assert the current value.
- [ ] **Step 2: Run the test.** It FAILS.
- [ ] **Step 3: Rewrite both files in JSX.**
  - Search: a card for the form, source status as Pills, and a table for the hits.
  - Logins: a Table, and the reveal form as a small Card.
- [ ] **Step 4: Run tests.** `tests/web/search.test.ts`, `tests/web/loginsView.test.tsx` and the app.test.ts logins blocks → PASS. Then run tsc.
- [ ] **Step 5: Commit** (if allowed): `feat(ui): midnight search and logins pages`

### Task 7: Whole-branch review and final check

**Files:**
- Test: `tests/web/ui.test.tsx` (add one test)

- [ ] **Step 1: Add the test `no page has inline script or external url`.**
  - Render each page with minimal views: setup, logins, reveal, jobs (empty and one job), job, and search.
  - Apply the same checks as in Task 2 Step 1.
- [ ] **Step 2: Run the full suite.** `node node_modules/vitest/vitest.mjs run` → all pass. tsc exit 0.
- [ ] **Step 3: Review the diff from `feat/claude-subscription` against the spec.** Check:
  - user-visible wording
  - field names
  - the CSP
  - the guard
  - secrets
  - the legacy classes
- [ ] **Step 4: Run `pnpm build:css` and start the app.** GET each page. Every page answers 200, and `/assets/app.css` answers 200.
- [ ] **Step 5: Commit** (if allowed): `test(ui): guard every page against inline scripts`
