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

Not in Phase 1: career-page forms, portal logins, browser extension, Telegram questions, automatic job search.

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

## Turn practice mode off

On the setup page, untick **Practice mode** and save. From then on, jobs that pass every check are really sent. The jobs page shows a banner while practice mode is on.

Jobs you practised stay recorded as practised. With practice mode off, open such a job and click **Send for real** to send it through the normal checks (daily cap, fact check, duplicates).

## Where your data lives

Everything is stored in the `data/` folder inside the project (or in the folder named by the `JOBAUTOMATE_DATA_DIR` environment variable):

- `secrets.json` – Claude key and Gmail app password (stored as plain text; the file is made readable by your user only, where the operating system allows it)
- `profile.json`, `settings.json` – your profile and settings
- `resumes/` – your uploaded resumes
- `jobautomate.sqlite` – the job records

`data/` is in `.gitignore` and is never committed. Back it up yourself if you want to keep it, and do not share it.

## What is sent to Claude

- Your profile facts (name, contact details, education, experience, skills, saved answers) and the labels and file names of your resumes.
- The job text, or the screenshot, you pasted.

Your Claude API key and Gmail app password are never put in a prompt, a log, or an error message. Resume files are not sent to Claude; they are only attached to the email.

## Disclaimer

You are responsible for how you use this tool. Many job portals forbid automated applications or scraping in their terms of service. Phase 1 only reads text you paste or a public page you link, and only emails addresses printed in the post. Check the terms of any site you use, and keep the volume low and the emails honest. Review what the tool writes before you turn practice mode off.

## Development

```bash
pnpm test        # run the tests
pnpm typecheck   # TypeScript check
pnpm dev         # start with auto-restart on file changes
```
