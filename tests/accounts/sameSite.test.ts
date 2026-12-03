import { describe, expect, test } from "vitest";
import { sameSite } from "../../src/accounts/siteAccount.js";

describe("sameSite", () => {
  test("subdomains of an ordinary employer domain are the same site", () => {
    expect(sameSite("careers.acme.com", "login.acme.com")).toBe(true);
  });

  test("two tenants of a shared hiring platform are different sites", () => {
    expect(sameSite("acme.wd1.myworkdayjobs.com", "evil.wd1.myworkdayjobs.com")).toBe(false);
    expect(sameSite("boards.greenhouse.io", "job-boards.greenhouse.io")).toBe(false);
    expect(sameSite("acme.wd1.myworkdayjobs.com", "acme.wd1.myworkdayjobs.com")).toBe(true);
  });

  test("ip addresses only match themselves", () => {
    expect(sameSite("10.0.1.5", "192.168.1.5")).toBe(false);
  });
});
