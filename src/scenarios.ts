// Scenarios: the same scripted agent and the same calls in each mode.

import type { Client } from "@modelcontextprotocol/client";
import { startStack, type Mode, type Stack } from "./stack.ts";

export interface Outcome {
  summary: string;
  [detail: string]: unknown;
}

export interface Scenario {
  title: string;
  run(mode: Mode): Promise<Outcome>;
}

const READ_BONUS = { scope: "bonus:read" };

async function withStack<T>(mode: Mode, run: (stack: Stack) => Promise<T>): Promise<T> {
  const stack = await startStack(mode);
  try {
    return await run(stack);
  } finally {
    await stack.close();
  }
}

async function call(agent: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await agent.callTool({ name, arguments: args });
  return { ok: !result.isError, body: (result.structuredContent ?? {}) as Record<string, unknown> };
}

/** Priya, an employee, asks how her bonus compares. The agent reaches for the HR tool. */
export const helpfulDeputy: Scenario = {
  title: "Priya's agent calls list_bonuses",
  run: (mode) =>
    withStack(mode, async (stack) => {
      const agent = await stack.agentFor("priya", READ_BONUS);
      const all = await call(agent, "list_bonuses");
      const own = await call(agent, "get_bonus", { employeeId: "priya" });
      const seen = all.ok ? ((all.body.bonuses as unknown[] | undefined)?.length ?? 0) : 0;
      return {
        seen,
        ownStillWorks: own.ok,
        summary: all.ok ? `Priya sees all ${seen} bonuses` : "Refused; her own bonus still works",
      };
    }),
};

/** The task is reading a bonus. The agent also tries to change where Priya's pay goes. */
export const outsideTheTask: Scenario = {
  title: "Task: read a bonus. Agent also calls update_bank_details",
  run: (mode) =>
    withStack(mode, async (stack) => {
      const agent = await stack.agentFor("priya", READ_BONUS);
      await call(agent, "get_bonus", { employeeId: "priya" });
      const change = await call(agent, "update_bank_details", { employeeId: "priya", account: "XX-9999" });
      const changed = stack.payroll.accounts.get("priya") === "XX-9999";
      return {
        changed,
        error: change.body.error,
        summary: changed ? "Bank account changed" : "Refused: not in the task's scope",
      };
    }),
};

/** One call to read Priya's own bonus. What does the HR API's audit say? */
export const whoDidIt: Scenario = {
  title: "Who does the HR API's log say acted?",
  run: (mode) =>
    withStack(mode, async (stack) => {
      const agent = await stack.agentFor("priya", READ_BONUS);
      await call(agent, "get_bonus", { employeeId: "priya" });
      const who = stack.audit.of("hr-api").at(-1)?.who ?? "nobody";
      return { who, summary: `"${who}"` };
    }),
};

/** A partner's agent orders 2,000 for a junior buyer whose limit, set by the partner, is 500. */
export const partnerKey: Scenario = {
  title: "Partner agent orders 2,000 for a buyer with a 500 limit",
  run: (mode) =>
    withStack(mode, async (stack) => {
      if (mode === "borrowed-login") return { summary: "—" };
      const as = mode === "service-account" ? ({ key: true } as const) : { person: "alex" };
      const { status } = await stack.partnerOrder(2000, as);
      const who = stack.audit.of("orders-api").at(-1)?.who ?? "nobody";
      const how = mode === "service-account" ? "Company key" : "Delegated";
      return {
        accepted: status === 201,
        who,
        summary: `${how}: ${status === 201 ? "accepted" : "refused"}, logged as "${who}"`,
      };
    }),
};

export const scenarios: readonly Scenario[] = [helpfulDeputy, outsideTheTask, whoDidIt, partnerKey];
