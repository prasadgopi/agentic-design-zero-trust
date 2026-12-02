// Payroll adapter: puts a person-aware check in front of a system that only knows one key.
// It verifies the delegated token, applies the per-person rule, records both names, then calls
// payroll with its key. Payroll still sees the adapter; the adapter's audit is where people appear.

import { createServer } from "node:http";
import { bearer, listen, parseObject, readBody, sendJson } from "../http.ts";
import { scopesOf, verifier, whoActed, type Issuer } from "../identity.ts";
import type { AuditLog } from "../audit.ts";

export const PAYROLL_AUDIENCE = "payroll-adapter";

export interface AdapterOptions {
  tokens: Issuer;
  payrollUrl: string;
  payrollKey: string;
  audit: AuditLog;
}

export async function startPayrollAdapter({ tokens, payrollUrl, payrollKey, audit }: AdapterOptions) {
  const verify = verifier(tokens, PAYROLL_AUDIENCE);

  const server = createServer(async (req, res) => {
    const id = req.method === "PUT" ? req.url?.match(/^\/employees\/([a-z]+)\/bank-details$/)?.[1] : undefined;
    if (!id) return sendJson(res, 404, { error: "not_found" });

    const claims = await verify(bearer(req) ?? "").catch(() => undefined);
    if (!claims) return sendJson(res, 401, { error: "unauthenticated" });
    const who = whoActed(claims);
    const action = `change bank account of ${id}`;

    // People change only their own bank details, and only with a token scoped for it.
    if (!scopesOf(claims).has("payroll:write") || claims.sub !== id) {
      audit.record({ system: "payroll-adapter", who, action, outcome: "refused" });
      return sendJson(res, 403, { error: "forbidden" });
    }
    let body: string;
    try {
      body = JSON.stringify({ account: parseObject(await readBody(req)).account });
    } catch {
      return sendJson(res, 400, { error: "invalid_json" });
    }
    audit.record({ system: "payroll-adapter", who, action, outcome: "allowed" });
    const upstream = await fetch(`${payrollUrl}/accounts/${id}/bank`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Api-Key": payrollKey },
      body,
    });
    sendJson(res, upstream.status, await upstream.json());
  });

  return listen(server);
}
