// Legacy payroll: accepts one static key per integration and has no idea of people.

import { createServer } from "node:http";
import { header, listen, parseObject, readBody, sendJson } from "../http.ts";
import type { AuditLog } from "../audit.ts";

export interface Payroll {
  url: string;
  /** Bank account on file per employee. */
  accounts: Map<string, string>;
  close(): Promise<void>;
}

export async function startPayroll(keys: Record<string, string>, audit: AuditLog): Promise<Payroll> {
  const accounts = new Map([
    ["priya", "CA-0001"],
    ["sam", "CA-0002"],
    ["morgan", "CA-0003"],
  ]);

  const server = createServer(async (req, res) => {
    const id = req.method === "PUT" ? req.url?.match(/^\/accounts\/([a-z]+)\/bank$/)?.[1] : undefined;
    if (!id) return sendJson(res, 404, { error: "not_found" });
    const integration = keys[header(req, "x-api-key") ?? ""];
    if (!integration) return sendJson(res, 401, { error: "unauthenticated" });
    let account: unknown;
    try {
      account = parseObject(await readBody(req)).account;
    } catch {
      return sendJson(res, 400, { error: "invalid_json" });
    }
    if (typeof account !== "string" || !accounts.has(id)) return sendJson(res, 400, { error: "invalid_request" });

    accounts.set(id, account);
    audit.record({ system: "payroll", who: integration, action: `change bank account of ${id}`, outcome: "allowed" });
    sendJson(res, 200, { employeeId: id, account });
  });

  const { url, close } = await listen(server);
  return { url, accounts, close };
}
