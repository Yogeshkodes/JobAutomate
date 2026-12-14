// Plain-language help text for the Job page: what each reason code means and what to do next.
// Kept apart from job.tsx so the page file holds layout only. Plain text; escaped when rendered.

/** Where the job's portal task stands, for the note on the job page. */
export type PortalWait = "queued" | "working" | "waiting_for_user";

/** The heading and sentence of the note shown while a portal task is open. */
export const PORTAL_WAIT_NOTE: Record<PortalWait, { title: string; text: string }> = {
  queued: {
    title: "Waiting for the browser extension.",
    text: "This application is queued for Naukri. The browser with the JobAutomate extension must be open to pick it up. Nothing happens until then.",
  },
  working: {
    title: "Working on Naukri.",
    text: "The extension is working on this application in a Naukri tab. Leave that tab alone until it finishes.",
  },
  waiting_for_user: {
    title: "Your turn on Naukri.",
    text: "Finish the application in the Naukri tab JobAutomate opened. The tool filled in what it could and stopped before the final click. It notices when Naukri confirms the application, and waits up to 30 minutes.",
  },
};

/** The label over the answer box of a job parked on a question. */
export function answerLabel(kind: "fact_check" | "recipient_confirm" | null): string {
  if (kind === "fact_check") {
    return "Type yes if these claims are true. Anything else rejects them: say what is true instead, for example: no, 3 years";
  }
  if (kind === "recipient_confirm") {
    return "Type yes only if each address matches the screenshot exactly. Anything else stops this job and nothing is sent";
  }
  return "Your answer (saved to your profile for next time)";
}

// Plain-language meaning of the reason codes the form channel leaves on a job.
// Every reason that stops before a submit click ends with "press Retry": the general Retry re-runs
// the form for those (RETRYABLE_HANDOFF_REASONS in pipeline/processJob.ts).
const FORM_REASON_HELP: Record<string, string> = {
  captcha: "The site shows a CAPTCHA (a test that checks you are a person). The tool never solves it. Finish this application yourself, or clear the CAPTCHA in the tool's browser and press Retry.",
  validation_error: "The site reported a problem with the answers after sending (a missing or invalid field). Check the screenshot, then finish the form yourself.",
  login_required: "The site wants you to log in first, and no saved login got through. Log in yourself and apply, or log in once in the tool's browser and press Retry.",
  register_required: "The site wants you to create an account first. Make one yourself and apply, or allow account creation in Setup and press Retry.",
  account_creation_disabled: "The site needs an account, and creating accounts is switched off in Setup. Make an account yourself, or switch it on in Setup and press Retry.",
  practice_mode: "Practice mode is on, so the tool did not log in or create an account. Turn practice mode off in Setup and press Retry to do it for real.",
  verification_timeout: "The tool created the account, but no verification mail arrived within 3 minutes. Confirm the mail yourself (the login is on the Logins page), then press Retry.",
  verification_failed: "The tool could not use the verification code or link from the mail. Confirm the account yourself (the login is on the Logins page), then press Retry.",
  registration_failed: "The tool could not create an account on the site (no usable sign-up form, or the site refused it). Nothing was sent. Make an account yourself, then press Retry.",
  registration_incomplete: "The sign-up form asks for something the tool has no answer for. Nothing was sent. Make the account yourself, then press Retry.",
  login_failed: "No saved login got past the site's login or sign-up page (no login form was found, or the site refused the login). Nothing was sent. Log in yourself in the tool's browser, then press Retry.",
  cross_site_redirect: "The site sent the browser to another website during the login, so the tool stopped and typed nothing there. Check the link, then apply yourself or press Retry.",
  combined_application_form: "The sign-in page is really an application form (it asks for a resume or many details). The tool does not send applications from a sign-in page. Apply yourself, or create the account yourself and press Retry.",
  not_found: "The tool could not find an application form on that page. Open the link and apply yourself, or press Retry if the page was only slow.",
  linkedin: "The only way to apply is through LinkedIn. The tool never opens LinkedIn, so apply there yourself.",
  setup_required: "Creating an account needs your Anthropic key and Gmail app password. Finish Setup and press Retry, or apply yourself.",
  linkedin_only: "The only apply link goes to LinkedIn. The tool never opens LinkedIn, so apply there yourself.",
  form_not_found: "The tool could not find an application form on that page. Open the link and apply yourself, or press Retry if the page was only slow.",
  browser_unavailable: "The browser could not start. If Chromium is not installed yet, run `npx playwright install chromium` in the project folder, then press Retry.",
  unconfirmed_submit: "The site gave no clear sign that the form went through. It may already have been received. Check the screenshot and the site before doing anything else.",
  form_error: "The form could not be filled in. Nothing was sent. Check the screenshot, then apply yourself or press Retry.",
};

// Plain-language meaning of the reason codes the portal channel leaves on a job (Naukri). Nothing
// here mentions a form screenshot: the portal channel keeps none.
const PORTAL_REASON_HELP: Record<string, string> = {
  portal_queued:
    "The application is queued for the browser extension. Keep the browser open with the JobAutomate extension turned on.",
  portal_login_required:
    "Naukri wants you to log in first. Log in to Naukri in the browser that has the JobAutomate extension, then press Retry. The tool never types, sends or stores your Naukri password.",
  portal_unknown_page:
    "The Naukri page did not look like anything the tool knows, so it stopped without clicking. Open the Naukri tab and apply yourself, then press Mark as done.",
  portal_fill_failed:
    "The tool could not fill in an answer on the Naukri page, so it stopped. Open the Naukri tab and finish the application yourself, then press Mark as done.",
  portal_page_changed:
    "The Naukri page changed while the tool was working on it, so it stopped and clicked nothing more. Open the Naukri tab and finish the application yourself.",
  portal_company_site:
    "Naukri sends applicants for this job to the company site, and the tool could not follow that link. Open the Naukri page, press Apply on company site and apply there yourself. Any apply links the tool found are listed under Triage below.",
  portal_unconfirmed:
    "The tool pressed the final button on Naukri but did not see Naukri confirm the application. It may have gone through. Open Naukri, check Applied jobs, and press Mark as done if it is listed.",
  portal_file_upload:
    "The Naukri page asks for a file upload (such as a resume), which the tool does not do. Open the Naukri tab and finish the application yourself.",
  portal_too_many_steps:
    "The Naukri questions kept going past the tool's step limit, so it stopped. Open the Naukri tab and finish the application yourself.",
  portal_off:
    "Portal applications are switched off in Setup, so nothing was queued for Naukri. Switch Portal apply mode on in Setup, or apply on Naukri yourself.",
  portal_job_not_ready:
    "The extension reported on this job while it was not waiting for a portal application, so the tool stopped. Apply on Naukri yourself, or press Retry if it is offered.",
  portal_url_rejected:
    "The page address is not one the extension may open (only pages on www.naukri.com are allowed), so nothing was opened. Apply on Naukri yourself.",
  portal_runner_error:
    "The browser extension could not finish its work on the Naukri page (it was switched off, the page loaded too slowly, the page moved to another address, or it lost contact with the app), so it stopped. Check that the extension is on, then open the Naukri tab and finish the application yourself and press Mark as done.",
  portal_task_closed:
    "The portal task ended without finishing, usually because the browser extension was not running. Keep the browser open with the extension on, then press Retry.",
  portal_waiting_for_other_question:
    "Another question for this job has to be answered first. The Naukri application starts again after you answer it.",
  decision_error:
    "The tool hit an unexpected error while deciding what to do on the Naukri page, so it stopped. Apply on Naukri yourself, or press Retry if it is offered.",
  unconfirmed_submit:
    "Naukri gave no clear sign that the application went through, so it may already have been sent. Open Naukri and check Applied jobs before doing anything else, then press Mark as done or Retry portal once.",
  fact_check_unresolved:
    "The generated answers could not be checked against your profile after several tries, so the tool stopped. Check your profile in Setup, or apply on Naukri yourself.",
  duplicate: "This role was already applied to (by this tool or by you), so the tool did not apply to it again.",
  daily_cap: "Today's portal cap is reached, so this application waits for tomorrow's sweep or a Retry.",
};

/** The portal line for a code. A timeout or restart reads differently when the user was the one being waited for. */
export function portalHelp(code: string, state: string): string | undefined {
  if (code === "portal_timeout") {
    return state === "needs_user"
      ? "The tool waited for you to finish on Naukri, but the time ran out. Finish the application in the Naukri tab JobAutomate opened, then press Mark as done below."
      : "The browser extension did not report back in time (it may be closed). Keep the browser open with the extension on, then press Retry.";
  }
  if (code === "portal_interrupted") {
    return state === "needs_user"
      ? "The app was restarted while the Naukri tab was waiting for you. Finish the application in the Naukri tab JobAutomate opened if it is not done, then press Mark as done below."
      : "The app was restarted while the extension was working on this application, so the tool stopped. Press Retry to queue it again, or apply on Naukri yourself.";
  }
  return PORTAL_REASON_HELP[code];
}

export const PORTAL_FALLBACK_HELP = "The tool stopped on the Naukri page and needs you to finish the application there.";

/** The plain-language help lines for a job's reason codes, in order (unknown codes have none). */
export function reasonHelp(reason: string | null, state = ""): string[] {
  if (!reason) return [];
  return reason
    .split(";")
    .map((part) => {
      const match = /^(?:(email|form|portal):\s*)?(.*)$/.exec(part.trim());
      const code = match?.[2] ?? "";
      return match?.[1] === "portal" ? portalHelp(code, state) : FORM_REASON_HELP[code];
    })
    .filter((text): text is string => text !== undefined);
}
