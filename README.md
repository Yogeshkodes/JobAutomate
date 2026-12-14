# JobAutomate

A self-hosted tool that helps you apply for jobs. You run it on your own computer, and one install serves one person.

## What Phase 1 does

You paste a job post (text, a public page link, or a screenshot) into a local web page. The tool then:

1. Reads the post with Claude and scores how well it fits your profile.
2. Picks the best of your uploaded resumes for the role.
3. Finds the HR email address that is written in the post.
4. Writes a short application email using only facts from your profile and the post.
5. Sends it from your own Gmail with the resume attached.

Every job is kept in a record you can open later: the original post, the score, the email, and why a job was skipped or stopped.

Safety rules built in:

- **Practice mode is on by default.** Emails are written and recorded but never sent.
- **It never emails an address that is not in the post.**
- **It stops and asks you** when the post wants something your profile cannot answer (for example, a current salary you never entered). You answer on the job's record page.
- **Daily cap** on sent emails (default 20). Jobs over the cap wait and are retried the next day.
- **No double applications.** The same post pasted twice (even with different spacing or case) is recognised, and no second email goes out.
- **LinkedIn links are never opened.** Paste the post text or upload a screenshot instead.

Phase 2 adds career-page forms (see [Career page forms](#career-page-forms)). Phase 3 adds [Telegram](#telegram) and a [Chrome extension](#chrome-extension). Phase 4 adds [Naukri applications](#naukri-applications), with a risk you should read first. Phase 5 adds [Auto search](#auto-search), which looks for jobs for you. It is off until you turn it on.

## Requirements

- Node.js 24 or newer
- [pnpm](https://pnpm.io/installation)
- Either a Claude subscription with [Claude Code](https://code.claude.com/docs/en/setup) installed on the same computer, or a Claude API key (paid, pay as you go)
- A Gmail account with 2-Step Verification turned on

## Install and run

```bash
git clone <this repository's URL>
cd JobAutomate
pnpm install
pnpm start
```

Career-page forms need a browser that the tool drives. Install it once, from the project folder:

```bash
npx playwright install chromium
```

This downloads Chromium (the open-source browser behind Chrome) for [Playwright](https://playwright.dev/docs/browsers), the library the tool uses to control it. Without it everything else still works; a job with an application form stops with a message that shows this command, and you can press **Retry** once it is installed.

Then open <http://127.0.0.1:4477>. The server only listens on your own computer (`127.0.0.1`), so nobody else on your network can reach it. To use another port, set the `JOBAUTOMATE_PORT` environment variable.

The first visit opens the setup page. Fill in:

- how the app reaches Claude: your Claude subscription or your API keys (see below),
- your Gmail address and app password (see below),
- your profile (name, phone, location, summary, education, experience, skills),
- one or more resumes (PDF or DOCX, up to 5 MB each), each with a label such as "Backend" or "Data".

Leave **practice mode** on for your first jobs. Check the emails the tool writes on each job's record page.

### Get a Claude API key

1. Sign in to the [Claude Console](https://platform.claude.com/) and add a payment method or credits.
2. Open the [API keys page](https://platform.claude.com/keys/api-keys) and click **Create key**. Name it, for example, "JobAutomate".
3. Copy the key right away. The Console shows it only once.
4. Set a monthly spend limit so a mistake cannot cost much: open [Spend limits](https://platform.claude.com/spending/spend-limits), click **Set limit** (or **Adjust limit**) next to **Monthly spend limit**, and enter an amount.

Official pages: [Get your Claude API key](https://platform.claude.com/docs/en/get-api-key), [Rate limits and spend limits](https://platform.claude.com/docs/en/api/rate-limits#spend-limits).

### One key or several

One API key is enough, and it works on its own. If you have more keys, paste them on the setup page under **More Anthropic API keys**, one per line (up to 10). Everyone who runs this tool enters their own keys; nothing is shared.

- Claude calls always use the first key that works, starting with the main key.
- The tool moves to the next key only when Anthropic refused the call: the key was rejected (it is skipped until you save the setup page again), it hit a rate limit (it rests for the wait Anthropic gives, or 60 seconds), or its credit ran out (it rests for an hour). Any other error is shown as it is and never repeated on another key, so a call is never paid for twice.
- The saved keys are never shown again. The page only says how many extra keys are saved. Leave the box blank to keep them, type new ones to replace them, or tick **Remove the saved extra keys**.
- Keys from the same Anthropic organization share that organization's rate and spend limits, so a second key from the same organization does not raise them. Only keys from different organizations add capacity.
- Paste API keys only (they start with `sk-ant-api`). A Claude Code login token (starts with `sk-ant-oat`) is refused: those tokens are for Claude Code itself, not for other apps.

### Use your Claude subscription

Instead of API keys, the app can use your own Claude subscription (Pro or Max) through Claude Code, Anthropic's command-line tool, installed on the same computer.

1. Install Claude Code: follow [Set up Claude Code](https://code.claude.com/docs/en/setup).
2. In a terminal, run `claude` once and log in with your Claude account (not with an API key).
3. On the setup page, under **How should the app reach Claude?**, choose **My Claude subscription (uses the Claude Code installed on this computer)**. No API key is needed for this.
4. If the app cannot find Claude Code, enter its full path in **Claude Code command** (the default is `claude`).
5. Press **Save**. Saving also runs the check. You can press **Check Claude Code** later to run it again. The check uses the command path that is saved, so press **Save** first if you changed it. The check finds Claude Code, reads its version, and makes one tiny call to prove the login works. The result shows on the setup page. The setup saves even when the check fails; fix what it says and press **Check Claude Code** again. When the app starts, it runs the same check without the tiny call and writes the result to the log.

Good to know:

- It uses the same limits as your own Claude use (the app counts against your 5-hour and weekly limits). When the limit is reached, jobs fail until it resets and you press **Retry**; Telegram tells you once when that happens. Auto search skips its Claude calls until then.
- If you also saved API keys, you can tick **When the subscription limit is reached, use the API keys**. It is off by default. When ticked, a call the subscription limit refused is sent with your API keys, which spends API credit. With it off, the app never spends API money in subscription mode.
- If Claude Code on this computer is logged in with an API key instead of your Claude account, the app refuses to use it in subscription mode, because that would spend API money. Log in with your Claude account (`claude auth login`) and press **Check Claude Code** again, or choose API keys.
- Optional: instead of Claude Code's own login, you can save tokens in **Claude subscription tokens** (one per line, up to 10). Make each one with `claude setup-token` while logged in to that Claude account; it starts with `sk-ant-oat`. The app passes the first token that is not at its limit to Claude Code, and moves to the next when a token reaches its limit. Jobs fail only when every token is limited. A token Claude refuses (expired or revoked) is named by its position, for example "token 2". With no tokens saved, the app uses Claude Code's own login as before, and it always ignores a `CLAUDE_CODE_OAUTH_TOKEN` set in your environment.
- If your Claude Code is too old to say how it is logged in, the check says the app could not tell.
- Claude Code runs in an empty folder of the app's own (`data/claude-code-workdir`), with no tools for writing emails and answering forms, and only web search and web fetch for auto search.
- For these calls the app switches off your CLAUDE.md files and auto memory, your hooks, all MCP servers (your own and the claude.ai connectors), the skills and plugins from your claude.ai account, and your output style. It also asks Claude Code to start in safe mode, which turns off the rest of your customisations.
- Text from a job post or a form that looks like a file mention (for example `@../secrets.json`) stays plain text: it never attaches a file. Claude Code is also told to refuse reading files outside the app's folder.
- What the app cannot switch off: settings, hooks and rules your organisation manages for Claude Code (managed settings), and any switch your Claude Code is too old to know. Keep Claude Code up to date (`claude update`); the file-mention switch needs version 2.1.299 or newer, but the app also changes such text itself, so that part works on any version.
- Anthropic's terms say third-party products may not offer claude.ai login or subscription limits without approval ([Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview)). This app never logs you in. Without saved tokens it never reads or stores your Claude login: it runs your own installed `claude`, which you logged into yourself, on your own computer. If you save subscription tokens, the app stores them in `data/secrets.json` and hands them only to your own installed `claude`. Check Anthropic's terms yourself before using tokens, and especially before using tokens from more than one account to get past a limit.

### Create a Gmail app password

The tool signs in to Gmail's mail server with an app password (a 16-character password that works for one app), not with your normal Google password.

1. Turn on 2-Step Verification for your Google Account if it is not on yet. App passwords only work with it.
2. Open <https://myaccount.google.com/apppasswords> and sign in.
3. Create a new app password and give it any name, for example "JobAutomate". Google shows a 16-character password.
4. Paste it into the setup page.

If you cannot find the option, Google lists these causes: 2-Step Verification is set up only with security keys, the account is a work or school account, or Advanced Protection is on. Changing your Google Account password revokes all app passwords, so you would need to create a new one.

Official page: [Sign in with app passwords](https://support.google.com/accounts/answer/185833).

## Adding a job

Paste the post text, a link to a public job page, or upload a screenshot.

- Links that redirect are not followed. If a link only bounces to another page, paste the text instead. LinkedIn links are never opened.
- Pasted text over 50,000 characters is refused. Paste only the job description. Text read from a link is cut at 50,000 characters.
- For a screenshot, the tool reads the email address from the image. Before the first real send it shows the address and asks you to confirm it matches the screenshot. Practice mode skips this question.
- If the email mentions a number, link or fact that is not in your profile, the job waits and shows the sentence it came from. Answer **yes** to confirm the claim is true, or type what is true instead.

## Career page forms

When a post has an apply link to a career page (not LinkedIn), the tool opens it in its own Chromium window and tries to apply there. It runs next to the email channel, so a post with both an email and a link can use both.

What it does:

1. Opens the page and finds the application form, following a "Apply" link or button and stepping through multi-page forms.
2. Fills each field from your profile and your saved answers. For anything else it asks Claude, which may only use facts from your profile and the post. If a required field cannot be answered, the job waits and asks you the question; your answer is saved and reused next time.
3. Attaches the best-matching resume.
4. Submits the form and looks for a clear success sign (a "thank you" text or page).

Things to know:

- **Practice mode fills the form and takes a full-page screenshot, but never submits and never registers an account.** It records the job as practised. You can see the filled answers and the screenshot on the job's page.
- **Watch it work.** The browser window is visible by default. To run it hidden, tick **Run the browser hidden** on the setup page (it applies the next time the browser starts, so restart the tool after changing it).
- **Daily cap** on forms (default 15), separate from the email cap. The same application page is never sent twice for the same job.
- **CAPTCHAs are never solved or bypassed.** If a page shows one, the job ends as `needs_user`.
- **`needs_user` is a hand-off.** The tool stops and the job page shows the apply link, the answers it prepared (copy them into the form), and the screenshot. Apply yourself, then press **Mark as done** so the job is recorded as sent and is not tried again. The reason shown on the page says why it stopped (CAPTCHA, login wall, form not found, and so on).
- **`unconfirmed_submit` means the tool pressed submit but saw no clear success sign within 15 seconds.** The application may have gone through. The tool never retries it by itself. Check the screenshot and the site. Then press **Mark as done**, or **Retry form once** if you are sure it did not go through.
- **Sites that need a login.** The tool never creates accounts unless you allow it: **Allow creating accounts on career sites** on the setup page is off by default. If it is on and a site asks for an account, the tool registers with your Gmail address and a generated 20-character password, then reads your Gmail inbox for the confirmation code or link. It opens your inbox read-only over IMAP (`imap.gmail.com`) with the same app password, looks for new mail from that site's domain for up to 3 minutes, and takes only the code or link. Mail content is not stored, logged, or sent to Claude. It still never registers in practice mode.
- **Your site logins** are stored encrypted in `data/vault.json` (key in `data/vault.key`). Open the **Logins** page to see the sites and usernames, and press **Reveal** to show one password. The page is only reachable from your own computer.
- **Not tested on real sites yet.** The forms are tested against local imitation pages only. How it behaves on Workday, Greenhouse or any other real site is unknown until you try it, so start in practice mode and check the screenshots.

## Naukri applications

**Read this first.** Applying on a job portal with automation may break that portal’s terms of use. Naukri can limit or close an account that it thinks is automated. The tool cannot prevent that. You carry the risk. If your Naukri account matters to you, use **Assisted** mode or leave this feature **Off**.

Naukri is the only portal, and it is tested against local imitation pages only. It has not been tried on the real site. Start in practice mode and watch what it does.

### How it works

The tool does not log in to Naukri and never sees your Naukri password. Your own Chrome does the work, through the [Chrome extension](#chrome-extension). When a job comes from Naukri (a Naukri link, or a Naukri apply link in the post), the tool queues a task. The extension asks for tasks, opens the job page in a background tab, and reports what it sees. The tool decides every step. The extension only does the one action it is told.

You must already be logged in to Naukri in that Chrome. If Naukri shows a login page, the job stops as `needs_user` and nothing is typed for you.

### Turn it on

1. Install and set up the extension (see [Chrome extension](#chrome-extension)).
2. In the extension’s options, tick **Let JobAutomate use this browser for portal applications**. It is off by default.
3. On the setup page, find **Portal applications** and choose a **Portal apply mode**. Save.
4. Log in to Naukri in the same Chrome.
5. Keep that Chrome open. The extension asks for a task about once a minute. If the browser is closed, nothing runs. A task that waits more than an hour is timed out and is not run later by itself.

### Modes

- **Off.** Nothing is queued. Naukri links are not touched.
- **Assisted** (the default). The tool fills in the screening questions it can answer from your profile, then stops before the last click. You check the answers and press the final button yourself in the tab. When the page shows that the application went through, the job is recorded as sent. If you do nothing for 30 minutes, the job becomes `needs_user`.
- **Auto.** The tool clicks Apply and submits by itself, but only when practice mode is off, the daily cap is not reached, the pacing gap has passed, and every answer passed the fact check. If it meets a question it cannot answer, it asks you (on the web page or in Telegram) and stops without submitting.

**Practice mode wins.** While practice mode is on, the extension only opens the page and reads the questions. It never clicks Apply, never answers and never submits. The job is recorded as practised, with the question list as the evidence.

### Daily cap and pacing

- **Daily portal cap:** 20 by default, separate from the email and form caps. For Auto, set it much lower (for example 5) and raise it only if Naukri leaves your account alone.
- **Seconds between two portal applications:** 90 by default, at least 45. Between actions on a page the extension also waits a random 2 to 8 seconds. For Auto, a longer gap is safer.
- One application runs at a time. A job you already applied to on Naukri is never applied to again.

### When something goes wrong

- A task that the browser stops answering for 3 minutes is failed as `portal_timeout`. It is never run again by itself.
- If the app restarts while the extension was working on a task, that task is failed as `portal_interrupted`. It is not run again by itself. Check the job on Naukri, then press **Retry** or **Mark as done**.
- If the tool pressed submit but saw no clear sign that it worked, the job is `unconfirmed_submit`. The application may have gone through. Open Naukri, look at your applied jobs, then press **Mark as done**, or **Retry portal once** if you are sure it did not.
- When Naukri sends you to the company’s own site, the tool hands that link to the [career page forms](#career-page-forms) instead.

## Telegram

Telegram is optional. With it you can send a job to the tool from your phone, answer its questions there, and get a hand-off message when you must finish an application yourself.

Set it up once:

1. In Telegram, open a chat with [@BotFather](https://t.me/BotFather) and send `/newbot`. It asks for a name and then a username. The username must end in `bot`. It then gives you a token.
2. Paste the token into **Telegram bot token** on the setup page and save. The bot starts within a moment; no restart is needed. Treat the token like a password.
3. Open a chat with your new bot and send `/start <code>`, where `<code>` is the pairing code shown on the setup page. The bot answers "Paired". The code works once; **Unpair** on the setup page removes the chat and makes a new code.

Official pages: [Bot tutorial](https://core.telegram.org/bots/tutorial), [BotFather and bot usernames](https://core.telegram.org/bots/features#botfather).

What the bot does:

- **Takes jobs.** Send the post as text, a forwarded message, a link or a screenshot (up to 5 MB). It replies with company, role, fit and what happened, plus the job's page path.
- **Asks questions.** When a job needs an answer, the bot sends the question. Reply to that message with your answer. Confirmations (the AI's claims, consent boxes, email addresses read from a screenshot) come with **Yes** and **No** buttons. A message that is not a reply is treated as a new job post, never as an answer.
- **Hands applications over.** When the tool cannot finish a form, the bot sends why, the apply link, the answers it prepared (never passwords), and your chosen resume as a file. Use **Mark as done** after you apply, or **Retry form once** when it is offered.
- **Reminds and expires.** A job that waits on you for 24 hours gets one reminder. After 7 days it is marked `expired` and the bot says so.

Privacy:

- The bot only answers the one chat you paired. Messages from any other chat get no reply at all.
- The tool asks Telegram for new messages (long polling), so nothing needs to reach your computer from outside.
- Messages are plain text and never contain the full job post, passwords or keys. Telegram itself can read what the bot sends, as it can for any bot chat.

## Chrome extension

The extension in [`extension/`](extension/README.md) sends the page you are reading to the tool. It is useful for sites where a pasted link would not work, for example a LinkedIn post you are looking at.

1. On the setup page, save your setup and copy the **extension token** (it is shown once; **Regenerate** makes a new one).
2. In Chrome open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose the `extension/` folder. Official steps: [Chrome extension tutorial](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world).
3. Open the extension's options, enter the port (default `4477`) and paste the token.
4. On a job page click the toolbar icon, then **Send this page to JobAutomate**. To send only part of a page, select the text, right-click and choose **Send selection to JobAutomate**.

Privacy:

- By default the extension reads a page **only when you click**. It never clicks, types or reads in the background. The one exception is the opt-in portal runner described in [Naukri applications](#naukri-applications), which acts only on Naukri job pages that your app hands it.
- It talks only to your own computer (`127.0.0.1` or `localhost`) and, for the portal runner, to `www.naukri.com`. The tool rejects any request without your token.
- The tool still never opens a LinkedIn link itself: it only works with the text you send.

## Auto search

Auto search looks for new jobs on a few public job boards and company career sites, a few times a day. Every job it finds goes through the same steps as a job you paste: fit score, resume choice, application. It is **off by default**. While it is off, it makes no network request at all.

**LinkedIn is never searched or opened.** Not as a source, not as a link inside a listing, not in a web search result.

Everything is set on the **Search** page: <http://127.0.0.1:4477/search>. The page also shows each source's status and the last 50 things it found, with the reason each one was kept or skipped.

### Sources

The free boards are on once you turn search on. Each one has its own rules, and the tool follows them:

- **Remotive.** Each job links back to Remotive and names it. At most 4 reads a day. Right now Remotive's robots.txt (a file where a site says what automated tools may read) blocks its job feed, so Remotive stays idle and the page says "blocked by robots.txt".
- **Remote OK.** Each job links back to Remote OK and names it. At most one read every 6 hours.
- **Himalayas.** Credited, and you apply only through Himalayas' own link for the job. At most one read every 2 hours.
- **Jobicy.** Credited, and you apply only through Jobicy's own link for the job. At most one read an hour.
- **Arbeitnow.** Free for personal use. Mostly jobs in Europe, so your locations filter out most of them. At most one read every 3 hours.
- **We Work Remotely.** Credited. It may answer 403 (the site refusing an automated request). Then it is marked blocked and left alone for a day. The tool never retries with a different identity.

Every found job shows where it came from, such as "via Himalayas", with a link back to the listing, on the jobs list, the job page and in the digest.

You can also add **company job boards**: public job lists that companies host on Greenhouse, Lever, Ashby or Workday. Type one per line on the Search page as `kind id label`, for example `greenhouse acme Acme Corp`. Workday has no documented public feed, so it may stop working when Workday changes it. A company board is read at most every 6 hours (Workday every 12).

What gets in: a listing must match one of your roles by title, be newer than the age limit (14 days by default), skip your exclude words, and fit your locations. Roles, locations and regions come from your profile when you leave them empty on the page. With no roles at all, nothing is fetched.

### Companies

Type company names on the Search page, one per line. Some big names are known to the tool: Deloitte, Capgemini, L&T, TCS, Infosys, Accenture, Wipro and Cognizant. For those it knows the career site. For any other name, write `Name | careers.example.com` to give the career site, or just the name to have it looked up by name.

Most big-company career sites have no public job feed. So companies are searched with Claude web search, which is paid and off by default (see below). While web search is off, the page lists those companies under "need web search", and nothing is done for them.

### Web search costs

Claude web search costs **USD 10 per 1,000 searches plus tokens** (the text Claude reads and writes), billed to your Claude API key. That is about USD 0.01 per search. It is off by default.

When you turn it on:

- It runs at most once a day.
- **Web searches per day** is the budget, 10 by default. The tool never goes over it.
- **Searches per run for your roles** is 3 by default. Each company you listed adds one request of up to 2 searches. When the career site is known, that request only looks there. Requests are trimmed or skipped so the day's budget still holds.
- Claude only gets your roles, skills, locations, regions, "remote only" and the age limit. Never your name, email or phone.
- A job it reports is only kept when the link really appeared in the search results.

### Turn it on

1. Open <http://127.0.0.1:4477/search>.
2. Tick **Search for jobs automatically**.
3. Under **What to look for**, type your roles, one per line (for example `Backend Developer`). Check the locations too.
4. Click **Save**.
5. Click **Search now** to run once right away. Otherwise the tool checks for due sources every 5 minutes (the first check is 2 minutes after the app starts), and each source then runs again every 12 hours by default (**Search every**).

Refresh the page to see the status table and the finds. Found jobs show up on the jobs page like any other job.

### Safety

- **Practice mode and the daily caps apply to found jobs exactly as to shared ones.** So does the fit threshold. Auto search never changes those settings.
- **No duplicates.** A listing seen before is skipped. So is a job that is already in the tool, from any source, by its link or by company and title. After the AI reads it, a found job that turns out to be a copy of another job is dropped.
- **Volume limits.** At most 25 new jobs per run and 60 per day by default. Extra finds wait for the next run, unless they are too old by then.
- **Slow and polite.** The tool names itself as `JobAutomate` to every site and obeys its robots.txt. It waits at least 2 seconds between two requests to the same site (31 seconds for Remotive). "Search now" still waits for each source's minimum gap.
- **Backoff** (waiting longer after a failure). If a site says "slow down", the tool waits as long as the site asks, or an hour. After an error it waits 30 minutes, then twice as long after each new failure, up to a day. One success resets it.
- A listing with only a short text gets its page read once (in the app's browser when the page needs JavaScript). If the page is still unreadable, the job is skipped.

### Telegram digest

If [Telegram](#telegram) is set up, the bot sends one summary a day after 19:00 (change the hour on the Search page). It lists the new matches by fit score, with "via" and the job's page path, how many jobs were dropped or filtered, and which sources had problems. It is only sent on a day when found jobs finished their check. Without Telegram, nothing is sent and nothing is lost.

Found jobs do not get one Telegram message each for sent, practised, dropped or failed. Those go into the digest. Questions and hand-offs still come at once, because they need you.

## Turn practice mode off

On the setup page, untick **Practice mode** and save. From then on, jobs that pass every check are really sent. The jobs page shows a banner while practice mode is on.

Jobs you practised stay recorded as practised. With practice mode off, open such a job and click **Send for real** to send it through the normal checks (daily cap, fact check, duplicates).

## Where your data lives

Everything is stored in the `data/` folder inside the project (or in the folder named by the `JOBAUTOMATE_DATA_DIR` environment variable):

- `secrets.json` – Claude key, Gmail app password, and the optional Telegram bot token, the bound chat and the extension token (stored as plain text; the file is made readable by your user only, where the operating system allows it)
- `profile.json`, `settings.json` – your profile and settings
- `resumes/` – your uploaded resumes
- `jobautomate.sqlite` – the job records, and for auto search: what each source found, each source's status and schedule, and cached robots.txt files
- `telegram-state.json` – the bot's place in your messages, the pairing code and which messages belong to which job
- `vault.json` and `vault.key` – site logins the tool created (passwords encrypted) and the key that opens them. Whoever has both files can read the passwords, so keep them together and private
- `browser-profile/` – the Chromium profile the tool uses (cookies and site sessions)
- `screenshots/` – screenshots of filled forms

`data/` is in `.gitignore` and is never committed. Back it up yourself if you want to keep it, and do not share it.

## What is sent to Claude

- Your profile facts (name, contact details, education, experience, skills, saved answers) and the labels and file names of your resumes.
- The job text, or the screenshot, you pasted.
- For career forms: the questions and answer options of the form fields the tool could not fill by rule, with the job details.
- For Naukri applications: the screening questions and answer options the page shows, with the job details.
- For auto search: the text of each found job (like a pasted post). With web search on, also your roles, skills, locations, regions, "remote only" and the age limit, but no name or contact details.

Your Claude API key, Gmail app password, Telegram bot token, extension token, site passwords and inbox mail are never put in a prompt, a log, or an error message. Resume files are not sent to Claude; they are only attached to the email or uploaded to the form.

## Disclaimer

You are responsible for how you use this tool. Many job portals forbid automated applications or scraping in their terms of service. The tool only emails addresses printed in the post. The career form channel drives a real browser on real sites, which many terms of service forbid for automated use, and creating accounts is a real action on your behalf. The Naukri channel can get your Naukri account restricted (see [Naukri applications](#naukri-applications)). Check the terms of any site you use, and keep the volume low and the emails honest. Review what the tool writes before you turn practice mode off.

## Development

```bash
pnpm test        # run the tests
pnpm typecheck   # TypeScript check
pnpm dev         # start with auto-restart on file changes
```
