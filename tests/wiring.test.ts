import { describe, expect, test, vi } from "vitest";
import { SetupRequiredError, type Ai } from "../src/ai/types.js";
import type { EmailSender } from "../src/apply/emailSender.js";
import type { Secrets } from "../src/config/secrets.js";
import { DEFAULT_SETTINGS } from "../src/config/settings.js";
import type { JobInput } from "../src/intake/intake.js";
import { emptyProfile } from "../src/profile/schema.js";
import {
  DEFAULT_PORT,
  SETUP_REQUIRED_MESSAGE,
  createFetchFn,
  createServices,
  parsePort,
  type ServiceFactories,
} from "../src/wiring.js";

const secrets: Secrets = {
  anthropicApiKey: "sk-ant-test",
  gmailAddress: "me@gmail.com",
  gmailAppPassword: "abcd efgh ijkl mnop",
};

const input: JobInput = { kind: "text", text: "Hiring an engineer", url: null };
const mail = {
  to: "hr@acme.com",
  subject: "Application",
  body: "Hello",
  attachment: { filename: "r.pdf", path: "/tmp/r.pdf" },
};

function fakeFactories() {
  const ai: Ai = {
    triage: vi.fn<Ai["triage"]>().mockRejectedValue(new Error("fake triage")),
    writeEmail: vi.fn<Ai["writeEmail"]>().mockRejectedValue(new Error("fake write")),
    answerFormFields: vi.fn<Ai["answerFormFields"]>().mockRejectedValue(new Error("fake form")),
  };
  const sender: EmailSender = { send: vi.fn<EmailSender["send"]>().mockResolvedValue({ messageId: "<id>" }) };
  const factories: ServiceFactories = {
    makeAi: vi.fn<ServiceFactories["makeAi"]>(() => ai),
    makeSender: vi.fn<ServiceFactories["makeSender"]>(() => sender),
  };
  return { ai, sender, factories };
}

describe("createServices", () => {
  test("before secrets exist, the AI and the sender refuse with 'Finish setup first'", async () => {
    const { factories } = fakeFactories();
    const services = createServices(null, emptyProfile, () => DEFAULT_SETTINGS, factories);

    await expect(services.ai.triage(input, emptyProfile())).rejects.toThrow(SETUP_REQUIRED_MESSAGE);
    await expect(services.ai.triage(input, emptyProfile())).rejects.toBeInstanceOf(SetupRequiredError);
    await expect(
      services.ai.writeEmail(
        {
          company: "",
          role: "",
          location: null,
          isRemote: false,
          contactEmails: [],
          applyUrls: [],
          requirements: [],
          fitScore: 0,
          fitReason: "",
          resumeId: null,
          postText: "",
        },
        emptyProfile(),
        "Main",
      ),
    ).rejects.toThrow(SETUP_REQUIRED_MESSAGE);
    await expect(services.sender.send(mail)).rejects.toThrow(SETUP_REQUIRED_MESSAGE);
    expect(factories.makeAi).not.toHaveBeenCalled();
    expect(factories.makeSender).not.toHaveBeenCalled();
  });

  test("saving secrets swaps in the real AI and sender without a restart", async () => {
    const { sender, factories } = fakeFactories();
    const services = createServices(null, () => ({ ...emptyProfile(), fullName: "Jane Doe" }), () => DEFAULT_SETTINGS, factories);

    services.onSecretsChanged(secrets);

    await expect(services.ai.triage(input, emptyProfile())).rejects.toThrow("fake triage");
    await expect(services.sender.send(mail)).resolves.toEqual({ messageId: "<id>" });
    expect(sender.send).toHaveBeenCalledWith(mail);
    expect(factories.makeAi).toHaveBeenCalledWith(secrets, expect.any(Function));
    expect(factories.makeSender).toHaveBeenCalledWith(secrets, "Jane Doe");
  });

  test("starts with the real services when secrets already exist", async () => {
    const { factories } = fakeFactories();
    const services = createServices(secrets, emptyProfile, () => DEFAULT_SETTINGS, factories);

    await expect(services.ai.triage(input, emptyProfile())).rejects.toThrow("fake triage");
  });

  test("rebuilding after a second save uses the newest secrets", () => {
    const { factories } = fakeFactories();
    const services = createServices(secrets, emptyProfile, () => DEFAULT_SETTINGS, factories);
    const next = { ...secrets, gmailAppPassword: "new password" };

    services.onSecretsChanged(next);

    expect(factories.makeSender).toHaveBeenLastCalledWith(next, "");
  });
});

describe("createFetchFn", () => {
  test("never follows redirects and passes the abort signal through", async () => {
    const res = { ok: false, status: 302, text: async () => "" };
    const impl = vi.fn(async () => res);
    const signal = new AbortController().signal;

    await expect(createFetchFn(impl)("https://example.com/job", { signal })).resolves.toBe(res);

    expect(impl).toHaveBeenCalledWith("https://example.com/job", { redirect: "manual", signal });
  });

  test("works without a signal", async () => {
    const impl = vi.fn(async () => ({ ok: true, status: 200, text: async () => "hi" }));

    await createFetchFn(impl)("https://example.com/job");

    expect(impl).toHaveBeenCalledWith("https://example.com/job", { redirect: "manual" });
  });
});

describe("parsePort", () => {
  test("defaults to 4477 when unset or blank", () => {
    expect(parsePort(undefined)).toBe(DEFAULT_PORT);
    expect(parsePort("  ")).toBe(DEFAULT_PORT);
  });

  test("accepts a valid port", () => {
    expect(parsePort("5000")).toBe(5000);
  });

  test.each(["0", "65536", "abc", "-1", "12.5", "99999999"])("rejects %s", (raw) => {
    expect(() => parsePort(raw)).toThrow(/JOBAUTOMATE_PORT/);
  });
});
