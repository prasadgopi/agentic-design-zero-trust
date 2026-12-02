// Prints each scenario's outcome in every mode as a Markdown table.

import { scenarios } from "./scenarios.ts";
import { MODES } from "./stack.ts";

const header = ["Scenario", "Service account", "Borrowed login", "Delegated"];
const rows: string[][] = [];
for (const scenario of scenarios) {
  const cells = [scenario.title];
  for (const mode of MODES) cells.push((await scenario.run(mode)).summary);
  rows.push(cells);
}

const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]?.length ?? 0)));
const format = (cells: string[]) => `| ${cells.map((c, i) => c.padEnd(widths[i] ?? 0)).join(" | ")} |`;

console.log(format(header));
console.log(`|${widths.map((w) => "-".repeat(w + 2)).join("|")}|`);
for (const row of rows) console.log(format(row));
