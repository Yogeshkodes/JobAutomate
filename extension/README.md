# JobAutomate Chrome extension

Sends the job post you are reading to your local JobAutomate app. It reads a page **only when you click**. It never clicks, types or reads in the background.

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
| Hosts `http://127.0.0.1/*`, `http://localhost/*` | Talk to the local app. No other site is ever contacted. |

It sends `POST http://127.0.0.1:<port>/api/intake` with `Authorization: Bearer <token>` and `{ url, title, text, selection? }` (text and selection at most 50,000 characters, title at most 500).

## Layout

- `lib/extract.js`, `lib/send.js`: pure helpers (no browser APIs), unit-tested in `tests/extension/`.
- `popup.*`, `options.*`, `background.js`: thin shells around the helpers.
- No icons are shipped yet; Chrome shows a letter placeholder.
