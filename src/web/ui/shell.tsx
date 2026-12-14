import type { Child } from "hono/jsx";
import type { JSX } from "hono/jsx/jsx-runtime";
import { ASSET_URLS } from "../assets.js";
import { cx } from "./components.js";
import { Icon, type IconName } from "./icons.js";

export type NavKey = "jobs" | "search" | "logins" | "setup";

const NAV: Array<{ key: NavKey; href: string; label: string; icon: IconName }> = [
  { key: "jobs", href: "/jobs", label: "Jobs", icon: "jobs" },
  { key: "search", href: "/search", label: "Search", icon: "search" },
  { key: "logins", href: "/logins", label: "Logins", icon: "logins" },
  { key: "setup", href: "/setup", label: "Setup", icon: "setup" },
];

// htmx's default is to swap nothing on a 4xx/5xx, so a failed request would look like no click at all.
// Here an error answer is swapped into the target as-is ("select": "unset" drops the element's
// hx-select, which would find nothing in a plain-text error body). The server's error bodies are fixed
// plain-text sentences.
const HTMX_CONFIG = JSON.stringify({
  allowEval: false,
  includeIndicatorStyles: false,
  selfRequestsOnly: true,
  responseHandling: [
    { code: "204", swap: false },
    { code: "[23]..", swap: true },
    { code: "[45]..", swap: true, error: true, select: "unset" },
    { code: "...", swap: false },
  ],
});

const NAV_LINK =
  "flex items-center gap-2.5 whitespace-nowrap rounded-lg px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";
// Below md the bar runs across the top, so the accent mark sits under the item instead of beside it.
// Below sm the nav icons and the logo text are dropped so all four labels fit on a phone.
const NAV_ACTIVE =
  "bg-raised text-white shadow-[inset_0_-2px_0_var(--color-accent)] md:shadow-[inset_2px_0_0_var(--color-accent)]";
const NAV_IDLE = "text-muted hover:bg-raised/60 hover:text-text";

export function Shell(props: { title: string; active?: NavKey; children?: Child }): JSX.Element {
  return (
    <html lang="en" class="bg-bg">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <title>{`${props.title} - JobAutomate`}</title>
        <link rel="stylesheet" href={ASSET_URLS.css} />
        <meta name="htmx-config" content={HTMX_CONFIG} />
        <script src={ASSET_URLS.htmx} defer></script>
      </head>
      <body class="min-h-screen bg-bg font-sans text-text antialiased">
        <a
          href="#main"
          class="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-lg focus:bg-accent focus:px-3.5 focus:py-2 focus:text-sm focus:font-semibold focus:text-accent-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-bg"
        >
          Skip to content
        </a>
        <div class="md:flex md:min-h-screen">
          <aside class="sticky top-0 z-10 flex items-center gap-4 border-b border-line bg-sidebar px-3 py-2.5 md:h-screen md:w-56 md:shrink-0 md:flex-col md:items-stretch md:gap-0 md:border-r md:border-b-0 md:px-3 md:py-5">
            <div class="flex shrink-0 items-center gap-2.5 px-1 md:mb-7 md:px-2">
              <span class="grid size-7 place-items-center rounded-lg bg-accent text-accent-ink">
                <Icon name="logo" class="size-4" />
              </span>
              <span class="sr-only text-sm font-semibold tracking-tight text-white sm:not-sr-only">JobAutomate</span>
            </div>
            <nav aria-label="Main" class="flex min-w-0 gap-1 overflow-x-auto md:flex-col md:overflow-visible">
              {NAV.map((item) => {
                const active = item.key === props.active;
                return (
                  <a
                    href={item.href}
                    class={cx(NAV_LINK, active ? NAV_ACTIVE : NAV_IDLE)}
                    aria-current={active ? "page" : undefined}
                  >
                    <Icon
                      name={item.icon}
                      class={cx("hidden size-4 shrink-0 sm:block", active ? "text-accent" : undefined)}
                    />
                    <span>{item.label}</span>
                  </a>
                );
              })}
            </nav>
          </aside>
          <main id="main" class="min-w-0 flex-1 px-4 py-6 sm:px-6 md:px-10 md:py-8">
            <div class="mx-auto w-full max-w-6xl">{props.children}</div>
          </main>
        </div>
      </body>
    </html>
  );
}
