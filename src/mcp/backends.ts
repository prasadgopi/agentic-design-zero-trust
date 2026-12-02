// How the MCP server reaches the HR API and payroll. One function per mode; the tools never change.
//
//   service-account  The server checks who called it, then calls downstream as itself.
//   borrowed-login   The server forwards the caller's own token: the passthrough MCP forbids.
//   delegated        The server accepts only tokens issued for it, and exchanges each one for a
//                    token valid for one downstream API, naming the person and the actors.

import type { Verify } from "../identity.ts";
import { exchangeToken, type ClientCredentials } from "../token-service/client.ts";
import { HR_AUDIENCE } from "../hr/api.ts";
import { PAYROLL_AUDIENCE } from "../payroll/adapter.ts";

export type Mode = "service-account" | "borrowed-login" | "delegated";

export interface Reply {
  status: number;
  body: Record<string, unknown>;
}

export interface Backend {
  getBonus(employeeId: string): Promise<Reply>;
  listBonuses(): Promise<Reply>;
  changeBankAccount(employeeId: string, account: string): Promise<Reply>;
}

/** Returns a backend for this caller, or undefined to reject the call. */
export type Connect = (token: string | undefined) => Promise<Backend | undefined>;

export interface Downstream {
  hrUrl: string;
  /** The legacy payroll system, reached with a static key. */
  payrollUrl: string;
  /** The person-aware adapter in front of payroll, reached with a token. */
  adapterUrl: string;
}

export function serviceAccount(down: Downstream, verifyCaller: Verify, keys: { hr: string; payroll: string }): Connect {
  return async (token) => {
    if (!(await verifyCaller(token ?? "").catch(() => undefined))) return undefined;
    const hr = { "X-Api-Key": keys.hr };
    const payroll = { "X-Api-Key": keys.payroll };
    return {
      getBonus: (id) => send("GET", `${down.hrUrl}/bonuses/${enc(id)}`, hr),
      listBonuses: () => send("GET", `${down.hrUrl}/bonuses`, hr),
      changeBankAccount: (id, account) =>
        send("PUT", `${down.payrollUrl}/accounts/${enc(id)}/bank`, payroll, { account }),
    };
  };
}

export function borrowedLogin(down: Downstream): Connect {
  return async (token) => {
    if (!token) return undefined;
    const auth = { Authorization: `Bearer ${token}` };
    return {
      getBonus: (id) => send("GET", `${down.hrUrl}/bonuses/${enc(id)}`, auth),
      listBonuses: () => send("GET", `${down.hrUrl}/bonuses`, auth),
      changeBankAccount: (id, account) =>
        send("PUT", `${down.adapterUrl}/employees/${enc(id)}/bank-details`, auth, { account }),
    };
  };
}

export function delegated(down: Downstream, verifyCaller: Verify, client: ClientCredentials): Connect {
  return async (token) => {
    if (!token || !(await verifyCaller(token).catch(() => undefined))) return undefined;
    // One exchange per call: a token for one downstream API, with only the scope this call needs.
    const sendAs = async (audience: string, scope: string, method: string, url: string, body?: unknown) => {
      const exchanged = await exchangeToken(client, token, audience, scope);
      if (!exchanged.ok) return { status: 403, body: { error: exchanged.error } };
      return send(method, url, { Authorization: `Bearer ${exchanged.token}` }, body);
    };
    return {
      getBonus: (id) => sendAs(HR_AUDIENCE, "bonus:read", "GET", `${down.hrUrl}/bonuses/${enc(id)}`),
      listBonuses: () => sendAs(HR_AUDIENCE, "bonus:read", "GET", `${down.hrUrl}/bonuses`),
      changeBankAccount: (id, account) =>
        sendAs(PAYROLL_AUDIENCE, "payroll:write", "PUT", `${down.adapterUrl}/employees/${enc(id)}/bank-details`, {
          account,
        }),
    };
  };
}

async function send(method: string, url: string, headers: Record<string, string>, body?: unknown): Promise<Reply> {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? headers : { ...headers, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const enc = encodeURIComponent;
