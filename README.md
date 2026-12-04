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

Phase 2 adds career-page forms (see [Career page forms](#career-page-forms)). Phase 3 adds [Telegram](#telegram) and a [Chrome extension](#chrome-extension). Phase 4 adds [Naukri applications](#naukri-applications), with a risk you should read first. Not built yet: automatic job search.

## Requirements

- Node.js 24 or newer
- [pnpm](https://pnpm.io/installation)
- A Claude API key (paid, pay as you go)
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

- your Claude API key and your Gmail address and app password (see below),
- your profile (name, phone, location, summary, education, experience, skills),
- one or more resumes (PDF or DOCX, up to 5 MB each), each with a label such as "Backend" or "Data".

Leave **practice mode** on for your first jobs. Check the emails the tool writes on each job's record page.

### Get a Claude API key

1. Sign in to the [Claude Console](https://platform.claude.com/) and add a payment method or credits.
2. Open the [API keys page](https://platform.claude.com/keys/api-keys) and click **Create key**. Name it, for example, "JobAutomate".
3. Copy the key right away. The Console shows it only once.
4. Set a monthly spend limit so a mistake cannot cost much: open [Spend limits](https://platform.claude.com/spending/spend-limits), click **Set limit** (or **Adjust limit**) next to **Monthly spend limit**, and enter an amount.

Official pages: [Get your Claude API key](https://platform.claude.com/docs/en/get-api-key), [Rate limits and spend limits](https://platform.claude.com/docs/en/api/rate-limits#spend-limits).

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

## Turn practice mode off

On the setup page, untick **Practice mode** and save. From then on, jobs that pass every check are really sent. The jobs page shows a banner while practice mode is on.

Jobs you practised stay recorded as practised. With practice mode off, open such a job and click **Send for real** to send it through the normal checks (daily cap, fact check, duplicates).

## Where your data lives

Everything is stored in the `data/` folder inside the project (or in the folder named by the `JOBAUTOMATE_DATA_DIR` environment variable):

- `secrets.json` – Claude key, Gmail app password, and the optional Telegram bot token, the bound chat and the extension token (stored as plain text; the file is made readable by your user only, where the operating system allows it)
- `profile.json`, `settings.json` – your profile and settings
- `resumes/` – your uploaded resumes
- `jobautomate.sqlite` – the job records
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

Your Claude API key, Gmail app password, Telegram bot token, extension token, site passwords and inbox mail are never put in a prompt, a log, or an error message. Resume files are not sent to Claude; they are only attached to the email or uploaded to the form.

## Disclaimer

You are responsible for how you use this tool. Many job portals forbid automated applications or scraping in their terms of service. The tool only emails addresses printed in the post. The career form channel drives a real browser on real sites, which many terms of service forbid for automated use, and creating accounts is a real action on your behalf. The Naukri channel can get your Naukri account restricted (see [Naukri applications](#naukri-applications)). Check the terms of any site you use, and keep the volume low and the emails honest. Review what the tool writes before you turn practice mode off.

## Development

```bash
pnpm test        # run the tests
pnpm typecheck   # TypeScript check
pnpm dev         # start with auto-restart on file changes
```
