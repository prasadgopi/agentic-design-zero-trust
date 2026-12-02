// Orders API: a supplier's API for partner companies (B2B).
//
// A partner can call it with one company-wide key, or with a delegated token for one of its people.
// The key lets the supplier enforce the company's limit. The token also carries the limit the
// partner vouches for that person, and names the person and any agent in the audit.

import { createServer, type IncomingMessage } from "node:http";
import { bearer, header, listen, parseObject, readBody, sendJson } from "../http.ts";
import { scopesOf, verifier, whoActed, type Issuer } from "../identity.ts";
import type { AuditLog } from "../audit.ts";

export const ORDERS_AUDIENCE = "orders-api";

export interface OrdersApiOptions {
  tokens: Issuer;
  /** Company-wide keys and the partner organisation each belongs to. */
  partnerKeys: Record<string, string>;
  /** Contracted order limit per partner organisation. */
  orgLimits: Record<string, number>;
  audit: AuditLog;
}

interface Caller {
  org: string;
  who: string;
  limit: number;
}

export async function startOrdersApi({ tokens, partnerKeys, orgLimits, audit }: OrdersApiOptions) {
  const verify = verifier(tokens, ORDERS_AUDIENCE);

  async function identify(req: IncomingMessage): Promise<Caller | undefined> {
    const key = header(req, "x-api-key");
    if (key !== undefined) {
      const org = partnerKeys[key];
      const limit = org ? orgLimits[org] : undefined;
      return org && limit !== undefined ? { org, who: org, limit } : undefined;
    }
    const claims = await verify(bearer(req) ?? "").catch(() => undefined);
    const orgLimit = claims?.org ? orgLimits[claims.org] : undefined;
    if (!claims?.org || orgLimit === undefined || !scopesOf(claims).has("orders:write")) return undefined;
    const limit = typeof claims.limit === "number" ? Math.min(claims.limit, orgLimit) : orgLimit;
    return { org: claims.org, who: `${whoActed(claims)} (${claims.org})`, limit };
  }

  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/orders") return sendJson(res, 404, { error: "not_found" });
    const caller = await identify(req);
    if (!caller) return sendJson(res, 401, { error: "unauthenticated" });

    let amount: unknown;
    try {
      amount = parseObject(await readBody(req)).amount;
    } catch {
      return sendJson(res, 400, { error: "invalid_json" });
    }
    if (typeof amount !== "number" || amount <= 0) return sendJson(res, 400, { error: "invalid_request" });

    const action = `order worth ${amount}`;
    if (amount > caller.limit) {
      audit.record({ system: "orders-api", who: caller.who, action, outcome: "refused" });
      return sendJson(res, 403, { error: "over_limit", limit: caller.limit });
    }
    audit.record({ system: "orders-api", who: caller.who, action, outcome: "allowed" });
    sendJson(res, 201, { org: caller.org, amount });
  });

  return listen(server);
}
