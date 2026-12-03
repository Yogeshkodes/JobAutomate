import { describe, expect, test, vi } from "vitest";
import { EmailSendError, createGmailSender } from "../../src/apply/emailSender.js";
import type { OutgoingEmail, TransportFactory } from "../../src/apply/emailSender.js";
import type { Secrets } from "../../src/config/secrets.js";

const secrets: Secrets = {
  anthropicApiKey: "sk-ant-test",
  gmailAddress: "me@gmail.com",
  gmailAppPassword: "abcd efgh ijkl mnop",
};

const mail: OutgoingEmail = {
  to: "hr@acme.com",
  subject: "Application: Engineer",
  body: "Hello,\n\nI would like to apply.",
  attachment: { filename: "resume.pdf", path: "/data/resumes/resume.pdf" },
};

type SendMail = ReturnType<TransportFactory>["sendMail"];

function senderWith(sendMail: ReturnType<typeof vi.fn<SendMail>>) {
  const transportFactory = vi.fn<TransportFactory>(() => ({ sendMail }));
  const sender = createGmailSender(secrets, "Jane Doe", transportFactory);
  return { sender, transportFactory };
}

function failWith(props: Record<string, unknown>, message = "boom"): Error {
  return Object.assign(new Error(message), props);
}

async function sendError(err: Error): Promise<EmailSendError> {
  const { sender } = senderWith(vi.fn<SendMail>().mockRejectedValue(err));
  const caught = await sender.send(mail).then(
    () => null,
    (e: unknown) => e,
  );
  expect(caught).toBeInstanceOf(EmailSendError);
  return caught as EmailSendError;
}

describe("createGmailSender", () => {
  test("connects to Gmail SMTP over TLS with the app password", () => {
    const { transportFactory } = senderWith(vi.fn<SendMail>());
    expect(transportFactory).toHaveBeenCalledWith({
      host: "smtp.gmail.com",
      port: 465,
      secure: true,
      auth: { user: "me@gmail.com", pass: "abcd efgh ijkl mnop" },
    });
  });

  test("sends from the configured address with the attachment and returns the message id", async () => {
    const sendMail = vi.fn<SendMail>().mockResolvedValue({ messageId: "<abc@gmail.com>" });
    const { sender } = senderWith(sendMail);

    await expect(sender.send(mail)).resolves.toEqual({ messageId: "<abc@gmail.com>" });

    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(sendMail).toHaveBeenCalledWith({
      from: { name: "Jane Doe", address: "me@gmail.com" },
      to: "hr@acme.com",
      subject: "Application: Engineer",
      text: "Hello,\n\nI would like to apply.",
      attachments: [{ filename: "resume.pdf", path: "/data/resumes/resume.pdf" }],
    });
  });

  test("maps EAUTH to code auth and never leaks the app password", async () => {
    const leaky = `Invalid login: 535-5.7.8 Username and Password not accepted (pass=${secrets.gmailAppPassword})`;
    const err = await sendError(failWith({ code: "EAUTH", responseCode: 535 }, leaky));
    expect(err.code).toBe("auth");
    expect(err.message).not.toContain(secrets.gmailAppPassword);
    expect(err.message).not.toContain("abcd");
    expect(err.message.length).toBeGreaterThan(0);
  });

  test.each(["ECONNECTION", "ETIMEDOUT", "ESOCKET", "EDNS", "ETLS", "ECONNREFUSED", "ENOTFOUND"])(
    "maps %s to code network",
    async (code) => {
      const err = await sendError(failWith({ code }));
      expect(err.code).toBe("network");
      expect(err.message).not.toContain(secrets.gmailAppPassword);
    },
  );

  test.each([
    { code: "EENVELOPE" },
    { code: "EMESSAGE", responseCode: 550 },
    { responseCode: 554 },
    { code: "EFILEACCESS" },
  ])("maps %o to code rejected", async (props) => {
    const err = await sendError(failWith(props));
    expect(err.code).toBe("rejected");
  });

  test("maps an error with no code at all to rejected", async () => {
    const err = await sendError(new Error("weird"));
    expect(err.code).toBe("rejected");
  });

  test("maps a thrown non-Error value to rejected", async () => {
    const { sender } = senderWith(vi.fn<SendMail>().mockRejectedValue("a string"));
    await expect(sender.send(mail)).rejects.toMatchObject({ code: "rejected" });
  });

  test("a rejected message never echoes the app password from the original error", async () => {
    const err = await sendError(
      failWith({ code: "EMESSAGE", response: `550 pass=${secrets.gmailAppPassword}` }, `bad ${secrets.gmailAppPassword}`),
    );
    expect(err.message).not.toContain(secrets.gmailAppPassword);
  });
});
