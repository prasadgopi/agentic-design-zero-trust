// HR API: the system of record for bonuses. It owns its rules and applies them to whoever it sees.
//
// It accepts two kinds of caller: a delegated token (a person, maybe via agents) or a static key
// that an administrator issued to a service account with read access to every bonus.

import { createServer, type IncomingMessage } from "node:http";
import { bearer, header, listen, sendJson } from "../http.ts";
import { scopesOf, verifier, whoActed, type Claims, type Issuer } from "../identity.ts";
import type { AuditLog } from "../audit.ts";

export const HR_AUDIENCE = "hr-api";

const EMPLOYEES: Record<string, { role: "employee" | "hr"; bonus: number }> = {
  priya: { role: "employee", bonus: 4200 },
  sam: { role: "employee", bonus: 3900 },
  morgan: { role: "hr", bonus: 5100 },
};

type Caller = { kind: "service"; name: string } | { kind: "person"; claims: Claims };

export interface HrApiOptions {
  tokens: Issuer;
  /** Static keys and the service account each belongs to. Each was granted read access to all bonuses. */
  serviceKeys: Record<string, string>;
  audit: AuditLog;
}

export interface HrApi {
  url: string;
  close(): Promise<void>;
}

export async function startHrApi({ tokens, serviceKeys, audit }: HrApiOptions): Promise<HrApi> {
  const verify = verifier(tokens, HR_AUDIENCE);

  async function identify(req: IncomingMessage): Promise<Caller | undefined> {
    const key = header(req, "x-api-key");
    if (key !== undefined) {
      const name = serviceKeys[key];
      return name ? { kind: "service", name } : undefined;
    }
    const token = bearer(req);
    if (!token) return undefined;
    try {
      return { kind: "person", claims: await verify(token) };
    } catch {
      return undefined;
    }
  }

  /** The API's own rule: people read their own bonus; HR reads every bonus. */
  function allowed(caller: Caller, employeeId: string | "*"): boolean {
    if (caller.kind === "service") return true;
    const { sub } = caller.claims;
    if (!scopesOf(caller.claims).has("bonus:read")) return false;
    return EMPLOYEES[sub]?.role === "hr" || employeeId === sub;
  }

  const server = createServer(async (req, res) => {
    const match = req.method === "GET" ? req.url?.match(/^\/bonuses(?:\/([a-z]+))?$/) : null;
    if (!match) return sendJson(res, 404, { error: "not_found" });

    const caller = await identify(req);
    if (!caller) return sendJson(res, 401, { error: "unauthenticated" });
    const who = caller.kind === "service" ? caller.name : whoActed(caller.claims);
    const employeeId = match[1] ?? "*";
    const action = `read bonus ${employeeId === "*" ? "of everyone" : `of ${employeeId}`}`;

    if (!allowed(caller, employeeId)) {
      audit.record({ system: "hr-api", who, action, outcome: "refused" });
      return sendJson(res, 403, { error: "forbidden" });
    }
    audit.record({ system: "hr-api", who, action, outcome: "allowed" });
    if (employeeId === "*") {
      return sendJson(res, 200, {
        bonuses: Object.entries(EMPLOYEES).map(([id, e]) => ({ employeeId: id, bonus: e.bonus })),
      });
    }
    const employee = EMPLOYEES[employeeId];
    if (!employee) return sendJson(res, 404, { error: "not_found" });
    sendJson(res, 200, { employeeId, bonus: employee.bonus });
  });

  return listen(server);
}
