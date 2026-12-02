import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { verifier } from "../src/identity.ts";
import { delegated } from "../src/mcp/backends.ts";
import { MCP_AUDIENCE, startHrMcp, type HrMcp } from "../src/mcp/server.ts";
import { exchangeToken } from "../src/token-service/client.ts";
import { startTokenService, type TokenService } from "../src/token-service/server.ts";

describe("Delegated MCP server", () => {
  let tokens: TokenService;
  let mcp: HrMcp;

  before(async () => {
    tokens = await startTokenService({
      name: "token-service",
      people: { priya: { scope: ["bonus:read"] } },
      clients: { assistant: { secret: "s", audiences: [MCP_AUDIENCE, "hr-api"], scope: ["bonus:read"] } },
    });
    const down = { hrUrl: "http://127.0.0.1:9", payrollUrl: "http://127.0.0.1:9", adapterUrl: "http://127.0.0.1:9" };
    const client = { tokenUrl: `${tokens.issuer}/token`, id: "hr-mcp", secret: "unused" };
    mcp = await startHrMcp(delegated(down, verifier(tokens, MCP_AUDIENCE), client));
  });

  after(async () => {
    await mcp.close();
    await tokens.close();
  });

  const initialize = (token: string) =>
    fetch(mcp.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "0" } },
      }),
    });

  async function tokenFor(audience: string) {
    const client = { tokenUrl: `${tokens.issuer}/token`, id: "assistant", secret: "s" };
    const result = await exchangeToken(client, await tokens.signIn("priya", "token-service", "assistant"), audience);
    assert.ok(result.ok);
    return result.token;
  }

  test("accepts a token issued for it", async () => {
    assert.equal((await initialize(await tokenFor(MCP_AUDIENCE))).status, 200);
  });

  test("rejects a token issued for another audience, at the door", async () => {
    assert.equal((await initialize(await tokenFor("hr-api"))).status, 401);
  });
});
