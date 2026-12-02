import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { AuditLog } from "../src/audit.ts";
import { HR_AUDIENCE, startHrApi } from "../src/hr/api.ts";
import { PAYROLL_AUDIENCE, startPayrollAdapter } from "../src/payroll/adapter.ts";
import { startPayroll, type Payroll } from "../src/payroll/legacy.ts";
import { exchangeToken } from "../src/token-service/client.ts";
import { startTokenService, type TokenService } from "../src/token-service/server.ts";

describe("APIs that accept delegated tokens", () => {
  let tokens: TokenService;
  let shortLived: TokenService;
  let hr: { url: string; close(): Promise<void> };
  let hrShort: { url: string; close(): Promise<void> };
  let payroll: Payroll;
  let adapter: { url: string; close(): Promise<void> };
  const audit = new AuditLog();
  const people = { priya: { scope: ["bonus:read", "payroll:write"] }, sam: { scope: ["bonus:read"] } };
  const clients = {
    agent: {
      secret: "s",
      audiences: [HR_AUDIENCE, PAYROLL_AUDIENCE, "elsewhere"],
      scope: ["bonus:read", "payroll:write"],
    },
  };

  before(async () => {
    tokens = await startTokenService({ name: "token-service", people, clients });
    shortLived = await startTokenService({ name: "token-service", people, clients, lifetimeSeconds: 1 });
    hr = await startHrApi({ tokens, serviceKeys: {}, audit });
    hrShort = await startHrApi({ tokens: shortLived, serviceKeys: {}, audit });
    payroll = await startPayroll({ "adapter-key": "payroll-adapter" }, audit);
    adapter = await startPayrollAdapter({ tokens, payrollUrl: payroll.url, payrollKey: "adapter-key", audit });
  });

  after(async () => {
    for (const s of [adapter, payroll, hrShort, hr, shortLived, tokens]) await s.close();
  });

  async function tokenFor(person: string, audience: string, scope: string, service = tokens) {
    const client = { tokenUrl: `${service.issuer}/token`, id: "agent", secret: "s" };
    const result = await exchangeToken(client, await service.signIn(person, "token-service", "agent"), audience, scope);
    assert.ok(result.ok);
    return result.token;
  }

  const get = (path: string, token: string, api = hr) =>
    fetch(`${api.url}${path}`, { headers: { Authorization: `Bearer ${token}` } });

  test("the HR API refuses a token issued for another audience", async () => {
    const token = await tokenFor("priya", "elsewhere", "bonus:read");
    assert.equal((await get("/bonuses/priya", token)).status, 401);
  });

  test("the HR API refuses a token from an issuer it does not trust", async () => {
    const token = await tokenFor("priya", HR_AUDIENCE, "bonus:read", shortLived);
    assert.equal((await get("/bonuses/priya", token, hrShort)).status, 200);
    assert.equal((await get("/bonuses/priya", token, hr)).status, 401);
  });

  test("the HR API refuses a token once it expires", async () => {
    const token = await tokenFor("priya", HR_AUDIENCE, "bonus:read", shortLived);
    assert.equal((await get("/bonuses/priya", token, hrShort)).status, 200);
    await sleep(2100);
    assert.equal((await get("/bonuses/priya", token, hrShort)).status, 401);
  });

  test("the HR API lets a person read their own bonus and nobody else's", async () => {
    const token = await tokenFor("priya", HR_AUDIENCE, "bonus:read");
    assert.equal((await get("/bonuses/priya", token)).status, 200);
    assert.equal((await get("/bonuses/sam", token)).status, 403);
  });

  test("the HR API refuses a token without the bonus:read scope", async () => {
    const token = await tokenFor("priya", HR_AUDIENCE, "payroll:write");
    assert.equal((await get("/bonuses/priya", token)).status, 403);
  });

  test("the payroll adapter refuses a token without the payroll:write scope", async () => {
    const token = await tokenFor("priya", PAYROLL_AUDIENCE, "bonus:read");
    const res = await fetch(`${adapter.url}/employees/priya/bank-details`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ account: "CA-6666" }),
    });
    assert.equal(res.status, 403);
    assert.equal(payroll.accounts.get("priya"), "CA-0001");
  });

  test("the payroll adapter lets a person change only their own bank details", async () => {
    const token = await tokenFor("priya", PAYROLL_AUDIENCE, "payroll:write");
    const change = (id: string) =>
      fetch(`${adapter.url}/employees/${id}/bank-details`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ account: "CA-7777" }),
      });
    assert.equal((await change("sam")).status, 403);
    assert.equal(payroll.accounts.get("sam"), "CA-0002");
    assert.equal((await change("priya")).status, 200);
    assert.equal(payroll.accounts.get("priya"), "CA-7777");
    const records = audit
      .of("payroll-adapter")
      .slice(-2)
      .map((r) => `${r.who}: ${r.outcome}`);
    assert.deepEqual(records, ["priya, via agent: refused", "priya, via agent: allowed"]);
    assert.equal(audit.of("payroll").at(-1)?.who, "payroll-adapter");
  });
});
