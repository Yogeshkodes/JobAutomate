# JobAutomate — Design

Date: 2026-12-03
Status: Approved by owner 2026-12-03

## 1. Intent and why

The owner is tired of applying to jobs by hand. Every application means finding the
post, opening the company site, re-typing the same resume facts into another form, and
writing another email. They want a personal tool that does this for them, end to end,
including pressing Submit / Send.

It must also be shareable: anyone can download it, run it on their own machine, and use
it with their own logins, API keys, email, resume and documents. No central server, and
the owner never holds anyone else's data.

Success looks like: the owner (and other users) spend minutes a day instead of hours,
applications go to the company's own career page or hiring email rather than mass
one-click portal spam, and no job-portal account gets banned.

## 2. Goals

1. **Two ways in, one pipeline.**
   - **Auto search:** the tool finds jobs on its own, on a schedule, from the user's
     target companies and roles.
   - **User share:** the user shares a job post or company post they found (LinkedIn,
     Naukri, anywhere) from their phone (Telegram bot) or laptop (browser extension).
2. **AI triage.** For each item: extract company, role, location, apply links and any
   contact email; score fit against the user's profile and preferences; drop poor fits.
3. **Every available apply path is used**, for the same job:
   - **Company career-page form:** find the form on the company site, fill it, submit.
   - **Email:** if the post gives an email ("send your resume to hr@..."), write a
     tailored email with the resume attached and send it from the user's chosen address.
   - **Portal Apply button:** if the job has an Apply button on Naukri or a similar
     portal, use it, through the user's own logged-in browser.
4. **Fully automatic final step.** The tool presses Submit and Send itself, within the
   guardrails in section 5.
5. **One profile per user** holds resume file(s), degree, results/marks, experience,
   skills, and canned answers to common questions (notice period, current and expected
   CTC, relocation, work authorisation, etc.). Answers the user gives later are saved
   back into it.
6. **Shareable, self-hosted.** Published on GitHub. Each user installs and runs it on
   their own laptop with their own credentials. A setup wizard collects everything; no
   file editing required.

## 3. Non-goals

- No hosted multi-user website or central server. No accounts, no storing other
  people's credentials anywhere but their own machine.
- No automated scrolling or scraping of logged-in LinkedIn. LinkedIn's User Agreement
  section 8.2 prohibits bots and automation extensions, and accounts can be restricted.
  LinkedIn is reached only when the user shares a post.
- No LinkedIn Easy Apply automation (same reason).
- No CAPTCHA solving or bot-detection evasion. CAPTCHA or login challenge = pause and
  ask the user.
- No scraping recruiter emails from third-party or leaked sources. Only emails that the
  job post itself publishes.
- No one-click desktop installer in the first version (see section 7).

## 4. Anti-goals (failure even if it "works")

- A user's Naukri or LinkedIn account gets restricted because of the tool.
- An application goes out with a wrong or made-up answer (wrong CTC, wrong name,
  invented experience), or to the wrong company.
- The same company/job gets applied to or emailed twice.
- Any user's secret (API key, email password, portal login) ends up in git, in logs,
  or in an LLM prompt.
- It becomes a big product the owner has to maintain full time.

## 5. Guardrails for automatic submit

These are the conditions under which the tool may press Submit / Send by itself:

1. **Unsure means stop.** If a form asks something with no answer in the profile, or the
   model's confidence in a generated answer is low, that application is not submitted.
   The tool asks the user on Telegram; the reply is saved into the profile for reuse,
   then the application continues.
2. **Practice mode first.** A per-user setting, on by default for new installs: the tool
   does everything except the final click/send, and records what it would have
   submitted. The user turns on auto mode when satisfied.
3. **Daily caps** per channel (per portal, per email account, career-page forms), set by
   the user, with conservative defaults (e.g. Naukri 20–30/day).
4. **Dedup.** One application per job, one email per contact per job. Checked before
   any send.
5. **Full record.** Every application is logged: source, company, role, channel, time,
   every field and answer submitted, email body sent, outcome or error. Viewable by the
   user at any time.
6. **Never fabricate.** Generated text (emails, free-text answers) may only use facts in
   the profile.

## 6. Approaches considered

| Approach | Summary | Trade-off | Decision |
|---|---|---|---|
| **A. Local app + extension + Telegram bot** | One background app on the laptop holds the queue, AI calls, profile and record. Telegram bot and browser extension are thin inputs. Playwright fills career-page forms; Gmail API/SMTP sends email; extension clicks portal Apply buttons in the user's real browser. | Some per-site form code to write and maintain. | **Chosen** |
| B. AI browser agent for every form (browser-use / Stagehand style) | AI looks at any page and clicks through it. | Works on odd sites without custom code, but slower (up to a minute per form), costlier, and occasionally clicks the wrong thing, which is dangerous with auto-submit. | **Kept only as a fallback inside A** for forms the normal filler cannot handle. |
| C. Fork AIHawk (~32.7k stars, Python) | Reuse an existing open-source job agent. | ~700 MB install, different flow; adding Telegram, extension and Naukri is more work than a small purpose-built app. | Dropped |
| Extension only | Everything inside a Chrome extension. | MV3 extensions cannot run long in the background, so auto search and Telegram don't fit. | Dropped |
| Hosted multi-user service | One server, user accounts. | Must store other people's credentials; security, auth, cost and liability make it a product, not a tool. | Dropped (owner chose self-hosted) |

Owner picked A, and the self-hosted "each user installs their own" model.

## 7. Decisions on the "how"

Decided with the owner:

- **Architecture A** (above), with AI-agent form filling only as a fallback.
- **Self-hosted per user.** Each user runs their own copy with their own credentials.
- **Tool presses Submit / Send itself**, under section 5's guardrails.
- **Both share channels:** Telegram bot (phone) and browser extension (laptop).
- **All apply paths:** career-page form, email, and portal Apply button, all used when
  available for the same job.
- **AI via the Claude API with the user's own API key** (not a Claude subscription),
  because it runs unattended in the background.

Claude's calls (owner can override):

- **Language:** TypeScript (strict), one language across app, extension and bot.
- **Runs on the user's laptop.** Auto mode works only while the laptop is on. The
  portal-apply path needs the user's browser anyway. A server deployment of the search
  and email parts is a possible later step, not v1.
- **Models:** a small, cheap Claude model for extraction and fit scoring; a stronger one
  for form answers and email writing. Users are told to set a monthly spend limit in
  the Anthropic console. Exact model IDs and pricing to be confirmed at build time.
- **Storage:** SQLite file per install for the queue, dedup and the application record.
- **Email (decided with owner): Gmail only, one dedicated job email per user.** The
  user enters it once in the setup wizard. Every email action uses that one address:
  sending applications, registering on job sites, and receiving verification codes.
  No second address anywhere in the tool. Mechanism (Claude's call): Gmail IMAP + SMTP
  with a Google app password, because each self-hosting user can set it up in minutes
  without creating a Google Cloud project; Gmail API OAuth is not in v1. Current Google
  rules for app passwords (2-step verification required) to be verified at build time.
- **Auto-search sources (v1):** public job-board APIs of the user's target companies
  (Greenhouse, Lever, Ashby) plus public job search APIs/web search. Never logged-in
  LinkedIn.
- **Install audience (v1):** people comfortable running a few terminal commands
  (developer friends). Must work on Windows and macOS. A double-click installer can be
  added later; nothing in the design should block it.
- **Setup wizard:** a local web page on first run that collects API key, email setup,
  Telegram bot token, resume upload and profile details, with a README explaining where
  to get each credential.
- **Secrets:** stored only on the user's machine, outside the repo, git-ignored; never
  logged; never sent to the LLM. Portal logins stay in the user's own browser session,
  not in the tool.

### Calls made after the builder review (owner can override)

- **Multiple paths for one job are intended.** Owner asked for form + email + portal
  Apply when all exist. Dedup is per (job, channel): at most one career-form submit, one
  email per contact, one portal apply per job. "Same job" matching is left to the builder
  (e.g. normalised company + title + source job ID/URL).
- **Unanswered questions.** A job waiting on a Telegram answer is parked in the queue
  with state `needs_input`; no browser session is held open. Other jobs keep going. A
  reminder is sent after 24 hours; the job expires after 7 days (posts go stale). When
  the user answers, the answer is saved to the profile and the job resumes from the
  start of its apply step.
- **Never-fabricate check is deterministic, not only a prompt rule.** Before any submit
  or send, a validation step checks that every number (CTC, notice period, years,
  marks), employer name, degree, college and date in generated text appears in the
  profile. Any mismatch = treat as unsure (section 5, rule 1). Built in phase 1.
- **Fit threshold** is a per-user setting with a default. Dropped jobs are kept in the
  record with their score and reason, so the user can review and re-queue them.
- **What "share" sends.** The extension sends the text (and URL) of the page the user is
  viewing. The Telegram bot accepts pasted text, forwarded messages, URLs and
  screenshots (read with Claude's image input). For a bare LinkedIn URL the tool does
  not fetch LinkedIn; it asks the user to send the text or a screenshot instead. Other
  public URLs (company pages, non-LinkedIn job pages) may be fetched.
- **Daily caps** are per channel per user. A job over the cap waits in the queue for the
  next day; it is not dropped.
- **Career-page scope:** the filler should attempt any site, not a fixed list. No-login
  forms (Greenhouse, Lever, Ashby, plain company forms, multi-page, file upload) come
  first. Login/account sites (Workday, SuccessFactors, PeopleStrong, TCS iBegin, etc.)
  are attempted too — see the account-creation decision in section 7a. The AI-agent
  fallback handles forms the normal filler cannot map.
- **Telegram hand-off when the tool can't finish.** Any application the tool cannot
  complete (blocked form, CAPTCHA, login wall, failed validation, unknown site) is sent
  to the user on Telegram with everything needed to finish by hand: job title, company,
  direct apply link, the matching resume file, and the answers it prepared, ready to
  copy. State `needs_user`; the user can mark it done from Telegram.
- **Data sent to the LLM.** Profile facts and the job text are sent to the Claude API
  (needed to write answers). Secrets never are. The README tells users this plainly.

### 7a. Decided with the owner after the builder review

- **Portal Apply (Naukri and similar) has an Auto option.** Per-user setting:
  `assisted` (extension fills, user clicks) or `auto` (extension clicks, with a low daily
  cap and human-like pacing). Works only while the user's Chrome is open. Naukri's terms
  prohibit automated crawling/scraping and unreasonable load; no explicit auto-apply
  clause was found. The README must state the account risk plainly. Default for new
  installs: `assisted` (Claude's call); the owner will use `auto`.
- **Multiple fixed resumes.** The user uploads several resume files, each with a label
  (e.g. "Frontend", "Full-stack"). The model picks the best one per job. Resume files
  are never rewritten by AI. Emails and free-text answers are written per job.
- **Workday and other login sites: attempt them.** If the tool cannot get through, it
  falls back to the Telegram hand-off above.
- **The tool creates accounts on job sites for the user.** Per-user setting, on for the
  owner. When a site needs an account, the tool registers with the user's main email,
  generates a strong unique password, and saves site + username + password in a local
  encrypted credential store on the user's machine (never in git, logs or LLM
  prompts). Later applications on the same site log in with the saved credentials. The
  user can view the saved logins (e.g. from the local UI) so they can sign in by hand.
- **One main email per user.** The same address is used to apply, to register on job
  sites, and to receive verification codes. The tool gets read access to this inbox,
  used only to find verification codes/links from the site it is registering on (match
  by sender domain and a short time window). It does not read, store or send other
  mail content to the LLM.
  - Mechanics: Gmail IMAP (read) + SMTP (send) with an app password (see section 7).

### 7b. Where jobs come from (auto search)

Three layers. Each user configures them in the setup wizard and settings.

1. **Built-in source connectors** — reliable, cheap, one small module each:
   - Remote boards with public APIs/feeds (verified live 2026-12-03): Remotive,
     RemoteOK, Himalayas, Jobicy, Arbeitnow; We Work Remotely RSS (not verified
     directly). Each has attribution rules (link back to the board's job URL, polling
     limits, e.g. Remotive ~4 calls/day); connectors must follow them.
   - Company career boards on common ATSs: Greenhouse, Lever, Ashby (public APIs),
     Workday (undocumented public listing endpoint, may change), plus others as
     needed.
   - Big MNCs (Deloitte, Capgemini, L&T, TCS, Infosys, Accenture, Wipro, Cognizant…)
     run on mixed systems (Workday, SuccessFactors, PeopleStrong, own portals). Each
     needs its own connector; v1 ships a few, users can request more.
2. **AI web search** — the "finds things itself" layer. A daily Claude API call with the
   server-side web search tool (USD 10 per 1,000 searches plus tokens, per
   platform.claude.com, 2026-12-03) looks for matching jobs anywhere on the public web
   and adds links to the queue. Less complete and costlier than connectors, but not
   limited to a list.
3. **User share** — anything the user finds, from any site, via Telegram or extension.

Users pick target companies, roles, locations and "remote only" in settings. The
applying side is not limited to the source list: any job link goes through the same
apply pipeline.

## 8. Build order

Each phase should be usable on its own.

1. **Profile + AI triage + email.** Setup wizard (minimal), profile, paste a post's text
   or link, get extraction + fit score, email written and sent (or drafted in practice
   mode). Record + dedup.
2. **Career-page form fill.** Find the application form from a company/job link, fill
   it from the profile, submit. Ask-on-unknown loop. AI-agent fallback.
3. **Share channels.** Telegram bot and browser extension feeding the queue.
4. **Portal Apply button** (Naukri first) via the extension, with daily caps.
5. **Auto search** on a schedule from target companies and roles.

## 9. Left to the builder

- Project layout, frameworks for the local web UI, and the extension/app message
  protocol.
- Profile schema details, as long as it covers section 2 item 5 and stores learned
  answers.
- How "confidence" is measured for the unsure-means-stop rule.
- How the app finds the application form on a company site.
- Scheduling mechanism for auto search.
- Exact default caps.
