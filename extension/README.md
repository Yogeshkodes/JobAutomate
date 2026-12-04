# JobAutomate Chrome extension

Sends the job post you are reading to your local JobAutomate app. It reads a page **only when you click**. It never clicks, types or reads in the background.

**Optional, off by default:** the portal task runner (see below) can open Naukri job pages in a background tab when your app asks it to. It only runs after you tick a box in the options.

## Install (unpacked, no build step)

1. Start JobAutomate (`pnpm start`) and open its setup page. Save your setup, then copy the **extension token** (shown once; **Regenerate** makes a new one).
2. In Chrome open `chrome://extensions`, switch on **Developer mode**, click **Load unpacked** and pick this `extension/` folder ([official steps](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world)).
3. Open the extension's **Options** (right-click the icon, then Options). Enter the port (default `4477`) and paste the token. Save.

## Use

- **Whole page:** click the toolbar icon, then **Send this page to JobAutomate**. The popup says what happened and shows an **Open job** link.
- **Part of a page:** select the text, right-click, **Send selection to JobAutomate**. The toolbar icon shows `OK` for a few seconds (or `!`; hover it to read why).

## What it can do

| Permission | Why |
| --- | --- |
| `activeTab` | Temporary access to the tab you clicked on, only after the click. |
| `scripting` | Runs one read-only function in that tab to get the selection, `document.body.innerText`, title and URL. |
| `contextMenus` | The "Send selection" menu entry. |
| `storage` | Keeps the port and token in `chrome.storage.local` (this browser profile only, not synced). |
| `alarms` | One alarm a minute that asks the app for a portal task. Exists only while the portal runner is switched on. |
| `tabs` | Opens, reads the address of, and closes the runner's own background tab. |
| Hosts `http://127.0.0.1/*`, `http://localhost/*` | Talk to the local app. |
| Host `https://www.naukri.com/*` | The only portal the runner can open and act on. |

`web_accessible_resources` lists the four adapter modules (`portals/bridge.js`, `index.js`, `naukri.js`, `origins.js`) for `https://www.naukri.com/*` only: the injected script loads them with `import()`.

It sends `POST http://127.0.0.1:<port>/api/intake` with `Authorization: Bearer <token>` and `{ url, title, text, selection? }` (text and selection at most 50,000 characters, title at most 500).

## Portal task runner (opt-in)

Options → **Let JobAutomate use this browser for portal applications** (off by default; stored in `chrome.storage.local`). When on:

1. An alarm fires every minute and the worker calls `GET /api/portal/next`. No task (204) means nothing happens.
2. For a task it opens the URL in a **background tab** (never focused), waits for the page to load, and injects the adapter (`portals/content.js`).
3. It loops: read the page → `POST /api/portal/report` → do the one action the app answers with (click Apply, fill answers, submit) → read again. Only one task runs at a time.
4. It closes the tab at the end, on `done`, on `stop`, and on any error. On an error it reports `{ kind: "unknown", note }` once and stops.

Limits that do not depend on the app: the task URL must be `https://www.naukri.com`; the tab must still be on that origin before every read and every action; `practice` tasks never act, `assisted` tasks only fill answers (you click), only `auto` may click Apply or submit; a task ends after 35 minutes. Switch the box off and the current task stops at its next step.

Automating a portal can break its terms and get your account restricted. The browser must stay open for tasks to run.

## Layout

- `lib/extract.js`, `lib/send.js`, `lib/portalRunner.js`: pure helpers (no browser APIs; the runner gets tabs, storage and fetch injected), unit-tested in `tests/extension/`.
- `portals/`: the Naukri adapter, plus `content.js` (the classic script that loads it) and `bridge.js` (the page-side entry the runner calls).
- `popup.*`, `options.*`, `background.js`: thin shells around the helpers.
- No icons are shipped yet; Chrome shows a letter placeholder.
