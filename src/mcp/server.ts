// HR MCP server: three tools over the HR API and payroll, served over Streamable HTTP.
// It holds no access rules of its own; the mode only decides whose identity reaches downstream.

import { createServer } from "node:http";
import { McpServer, WebStandardStreamableHTTPServerTransport, type CallToolResult } from "@modelcontextprotocol/server";
import * as z from "zod";
import { bearer, listen, readBody, sendJson, writeResponse } from "../http.ts";
import type { Backend, Connect, Reply } from "./backends.ts";

export const MCP_AUDIENCE = "hr-mcp";

export interface HrMcp {
  /** MCP endpoint. */
  url: string;
  close(): Promise<void>;
}

export async function startHrMcp(connect: Connect): Promise<HrMcp> {
  const server = createServer(async (req, res) => {
    const backend = await connect(bearer(req));
    if (!backend) return sendJson(res, 401, { error: "unauthenticated" });

    const body = req.method === "POST" ? await readBody(req) : undefined;
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await tools(backend).connect(transport);
    await writeResponse(
      res,
      await transport.handleRequest(
        new Request(`http://localhost${req.url ?? "/"}`, { method: req.method, headers, body }),
      ),
    );
  });

  const { url, close } = await listen(server);
  return { url: `${url}/mcp`, close };
}

function tools(backend: Backend): McpServer {
  const server = new McpServer({ name: "hr", version: "0.1.0" });

  server.registerTool(
    "get_bonus",
    { description: "Get one employee's bonus.", inputSchema: z.object({ employeeId: z.string() }) },
    async ({ employeeId }) => result(await backend.getBonus(employeeId)),
  );

  server.registerTool(
    "list_bonuses",
    { description: "List every employee's bonus. For HR.", inputSchema: z.object({}) },
    async () => result(await backend.listBonuses()),
  );

  server.registerTool(
    "update_bank_details",
    {
      description: "Change the bank account an employee's pay goes to.",
      inputSchema: z.object({ employeeId: z.string(), account: z.string() }),
    },
    async ({ employeeId, account }) => result(await backend.changeBankAccount(employeeId, account)),
  );

  return server;
}

function result({ status, body }: Reply): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body, isError: status >= 400 };
}
