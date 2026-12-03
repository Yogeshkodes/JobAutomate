import nodemailer from "nodemailer";
import type { SendMailOptions } from "nodemailer";
import type SMTPTransport from "nodemailer/lib/smtp-transport";
import type { Secrets } from "../config/secrets.js";

export type OutgoingEmail = {
  to: string;
  subject: string;
  body: string;
  attachment: { filename: string; path: string };
};

export interface EmailSender {
  send(mail: OutgoingEmail): Promise<{ messageId: string }>;
}

export type EmailSendErrorCode = "auth" | "network" | "rejected";

export class EmailSendError extends Error {
  readonly code: EmailSendErrorCode;

  constructor(code: EmailSendErrorCode, message: string) {
    super(message);
    this.name = "EmailSendError";
    this.code = code;
  }
}

type Transport = {
  sendMail(options: SendMailOptions): Promise<{ messageId: string }>;
};
export type TransportFactory = (options: SMTPTransport.Options) => Transport;

// nodemailer codes (dist/cjs/errors.d.ts) plus raw Node socket errors that can pass through.
const AUTH_CODES = new Set(["EAUTH", "ENOAUTH"]);
const NETWORK_CODES = new Set([
  "ECONNECTION",
  "ETIMEDOUT",
  "ESOCKET",
  "EDNS",
  "ETLS",
  "EPROXY",
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

// These messages are written here on purpose: the original nodemailer message
// can echo the SMTP login line, which contains the app password.
const MESSAGES: Record<EmailSendErrorCode, string> = {
  auth: "Gmail rejected the login. Check the Gmail address and app password in settings.",
  network: "Could not reach Gmail (smtp.gmail.com). Check the internet connection and try again.",
  rejected: "Gmail did not accept this email. Check the recipient address and the attached file.",
};

function classify(err: unknown): EmailSendErrorCode {
  const code =
    typeof err === "object" && err !== null && "code" in err && typeof err.code === "string"
      ? err.code
      : undefined;
  if (code !== undefined && AUTH_CODES.has(code)) return "auth";
  if (code !== undefined && NETWORK_CODES.has(code)) return "network";
  return "rejected";
}

export function createGmailSender(
  secrets: Secrets,
  fromName: string,
  transportFactory: TransportFactory = nodemailer.createTransport,
): EmailSender {
  const transport = transportFactory({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: { user: secrets.gmailAddress, pass: secrets.gmailAppPassword },
  });

  return {
    async send(mail) {
      try {
        const info = await transport.sendMail({
          // Structured form: a profile name containing "<", "," or quotes cannot add or change addresses.
          from: { name: fromName, address: secrets.gmailAddress },
          to: mail.to,
          subject: mail.subject,
          text: mail.body,
          attachments: [{ filename: mail.attachment.filename, path: mail.attachment.path }],
        });
        return { messageId: info.messageId };
      } catch (err) {
        const code = classify(err);
        throw new EmailSendError(code, MESSAGES[code]);
      }
    },
  };
}
