// Starts every system for one mode. Only the MCP server's mode and the token the agent holds change.
//
//   agent ─▶ hr-mcp ─▶ hr-api
//                  └─▶ payroll-adapter ─▶ payroll      (delegated, borrowed-login)
//                  └─▶ payroll                         (service-account)
//
//   partner-agent ─▶ orders-api                        (B2B: company key, or a token for one person)

import { randomBytes } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { AuditLog } from "./audit.ts";
import { verifier } from "./identity.ts";
import { HR_AUDIENCE, startHrApi } from "./hr/api.ts";
import { borrowedLogin, delegated, serviceAccount, type Connect, type Mode } from "./mcp/backends.ts";
import { MCP_AUDIENCE, startHrMcp } from "./mcp/server.ts";
import { ORDERS_AUDIENCE, startOrdersApi } from "./orders/api.ts";
import { PAYROLL_AUDIENCE, startPayrollAdapter } from "./payroll/adapter.ts";
import { startPayroll, type Payroll } from "./payroll/legacy.ts";
import { exchangeToken, type ClientCredentials } from "./token-service/client.ts";
import { startTokenService } from "./token-service/server.ts";

export type { Mode };
export const MODES: readonly Mode[] = ["service-account", "borrowed-login", "delegated"];

export const PARTNER_ORG = "partner-co";

export interface Stack {
  mode: Mode;
  audit: AuditLog;
  payroll: Payroll;
  /** An agent acting for this person, holding the token its mode gives it. */
  agentFor(person: string, task: { scope: string }): Promise<Client>;
  /** A partner's agent placing an order: with the company key, or delegated for one partner employee. */
  partnerOrder(amount: number, as: { key: true } | { person: string }): Promise<{ status: number; body: unknown }>;
  close(): Promise<void>;
}

export async function startStack(mode: Mode): Promise<Stack> {
  const audit = new AuditLog();
  const secret = () => randomBytes(24).toString("base64url");
  const keys = { hr: secret(), payroll: secret(), adapter: secret(), partner: secret() };
  const secrets = { assistant: secret(), mcp: secret(), partnerAgent: secret() };

  const partnerIdp = await startTokenService({
    name: "partner-idp",
    people: { alex: { scope: ["orders:write"], claims: { limit: 500 } } },
  });
  const tokens = await startTokenService({
    name: "token-service",
    people: {
      priya: { scope: ["bonus:read", "payroll:write"] },
      sam: { scope: ["bonus:read", "payroll:write"] },
      morgan: { scope: ["bonus:read", "payroll:write"] },
    },
    clients: {
      assistant: { secret: secrets.assistant, audiences: [MCP_AUDIENCE], scope: ["bonus:read", "payroll:write"] },
      "hr-mcp": {
        secret: secrets.mcp,
        resource: MCP_AUDIENCE,
        audiences: [HR_AUDIENCE, PAYROLL_AUDIENCE],
        scope: ["bonus:read", "payroll:write"],
      },
      "partner-agent": {
        secret: secrets.partnerAgent,
        partner: partnerIdp.issuer,
        audiences: [ORDERS_AUDIENCE],
        scope: ["orders:write"],
      },
    },
    partners: [{ issuer: partnerIdp.issuer, jwksUrl: partnerIdp.jwksUrl, org: PARTNER_ORG, carry: ["limit"] }],
  });
  const tokenUrl = `${tokens.issuer}/token`;

  const hr = await startHrApi({ tokens, serviceKeys: { [keys.hr]: "svc-hr-mcp" }, audit });
  const payroll = await startPayroll({ [keys.payroll]: "svc-hr-mcp", [keys.adapter]: "payroll-adapter" }, audit);
  const adapter = await startPayrollAdapter({ tokens, payrollUrl: payroll.url, payrollKey: keys.adapter, audit });
  const orders = await startOrdersApi({
    tokens,
    partnerKeys: { [keys.partner]: PARTNER_ORG },
    orgLimits: { [PARTNER_ORG]: 100_000 },
    audit,
  });

  const down = { hrUrl: hr.url, payrollUrl: payroll.url, adapterUrl: adapter.url };
  const verifyCaller = verifier(tokens, MCP_AUDIENCE);
  const mcpClient: ClientCredentials = { tokenUrl, id: "hr-mcp", secret: secrets.mcp };
  const connect: Connect =
    mode === "service-account"
      ? serviceAccount(down, verifyCaller, { hr: keys.hr, payroll: keys.payroll })
      : mode === "borrowed-login"
        ? borrowedLogin(down)
        : delegated(down, verifyCaller, mcpClient);
  const mcp = await startHrMcp(connect);

  // The token the agent holds in each mode.
  async function agentToken(person: string, scope: string): Promise<string> {
    if (mode === "service-account") return tokens.signIn(person, MCP_AUDIENCE);
    if (mode === "borrowed-login") return tokens.signIn(person, [HR_AUDIENCE, PAYROLL_AUDIENCE]);
    const assistant = { tokenUrl, id: "assistant", secret: secrets.assistant };
    const signIn = await tokens.signIn(person, tokens.name, "assistant");
    const exchanged = await exchangeToken(assistant, signIn, MCP_AUDIENCE, scope);
    if (!exchanged.ok) throw new Error(`Token exchange failed: ${exchanged.error}`);
    return exchanged.token;
  }

  const clients: Client[] = [];
  return {
    mode,
    audit,
    payroll,
    async agentFor(person, task) {
      const token = await agentToken(person, task.scope);
      const client = new Client({ name: "scripted-agent", version: "0.1.0" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(mcp.url), {
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
        }),
      );
      clients.push(client);
      return client;
    },
    async partnerOrder(amount, as) {
      let auth: Record<string, string>;
      if ("key" in as) {
        auth = { "X-Api-Key": keys.partner };
      } else {
        const partnerAgent = { tokenUrl, id: "partner-agent", secret: secrets.partnerAgent };
        const signIn = await partnerIdp.signIn(as.person, tokens.name, "partner-agent");
        const exchanged = await exchangeToken(partnerAgent, signIn, ORDERS_AUDIENCE, "orders:write");
        if (!exchanged.ok) throw new Error(`Token exchange failed: ${exchanged.error}`);
        auth = { Authorization: `Bearer ${exchanged.token}` };
      }
      const res = await fetch(`${orders.url}/orders`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ item: "bearings", amount }),
      });
      return { status: res.status, body: await res.json() };
    },
    async close() {
      await Promise.all(clients.map((c) => c.close()));
      for (const s of [mcp, orders, adapter, payroll, hr, tokens, partnerIdp]) await s.close();
    },
  };
}
