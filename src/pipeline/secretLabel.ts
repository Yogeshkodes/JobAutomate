// Passwords are never stored with the prepared answers. This is the one rule that keeps a label that
// looks like a secret off the job page and out of Telegram, should one ever appear.
const SECRET_LABEL = /password|passcode|passphrase/i;

/** True when an answer's label names a secret, so its value must be hidden or left out. */
export function isSecretLabel(label: string): boolean {
  return SECRET_LABEL.test(label);
}
