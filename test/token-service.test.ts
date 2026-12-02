import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { decodeJwt } from "jose";
import { verifier, type Claims } from "../src/identity.ts";
import { exchangeToken, type ClientCredentials } from "../src/token-service/client.ts";
import { startTokenService, type TokenService } from "../src/token-service/server.ts";

describe("Token exchange", () => {
  let partner: TokenService;
  let tokens: TokenService;
  let agent: ClientCredentials;
  let server: ClientCredentials;
  let partnerAgent: ClientCredentials;

  before(async () => {
    partner = await startTokenService({
      name: "partner-idp",
      people: { alex: { scope: ["orders:write"], claims: { limit: 500, org: "someone-else" } } },
    });
    tokens = await startTokenService({
      name: "token-service",
      people: { priya: { scope: ["read", "write"] } },
      clients: {
        agent: { secret: "agent-secret", audiences: ["mcp"], scope: ["read", "write"] },
        server: { secret: "server-secret", resource: "mcp", audiences: ["api"], scope: ["read"] },
        "partner-agent": {
          secret: "pa-secret",
          partner: partner.issuer,
          audiences: ["orders"],
          scope: ["orders:write"],
        },
      },
      partners: [{ issuer: partner.issuer, jwksUrl: partner.jwksUrl, org: "partner-co", carry: ["limit"] }],
    });
    const tokenUrl = `${tokens.issuer}/token`;
    agent = { tokenUrl, id: "agent", secret: "agent-secret" };
    server = { tokenUrl, id: "server", secret: "server-secret" };
    partnerAgent = { tokenUrl, id: "partner-agent", secret: "pa-secret" };
  });

  after(async () => {
    await tokens.close();
    await partner.close();
  });

  const signIn = () => tokens.signIn("priya", "token-service", "agent");

  async function exchanged(client: ClientCredentials, subject: string, audience: string, scope?: string) {
    const result = await exchangeToken(client, subject, audience, scope);
    assert.ok(result.ok, `exchange failed: ${result.ok ? "" : result.error}`);
    return { token: result.token, claims: decodeJwt(result.token) as Claims };
  }

  test("names the person as subject and the client as actor, for one audience, for five minutes", async () => {
    const { token, claims } = await exchanged(agent, await signIn(), "mcp", "read");
    assert.equal(claims.sub, "priya");
    assert.deepEqual(claims.act, { sub: "agent" });
    assert.equal(claims.aud, "mcp");
    assert.equal(claims.scope, "read");
    assert.equal((claims.exp ?? 0) - (claims.iat ?? 0), 300);
    assert.equal((await verifier(tokens, "mcp")(token)).sub, "priya");
  });

  test("a second exchange nests the earlier actor, current actor outermost", async () => {
    const { token } = await exchanged(agent, await signIn(), "mcp", "read");
    const { claims } = await exchanged(server, token, "api", "read");
    assert.deepEqual(claims.act, { sub: "server", act: { sub: "agent" } });
  });

  test("scope only narrows: the result is what the request, the subject and the client all allow", async () => {
    const { claims } = await exchanged(agent, await signIn(), "mcp", "read write admin");
    assert.equal(claims.scope, "read write");
    const { token } = await exchanged(agent, await signIn(), "mcp", "read");
    assert.deepEqual(await exchangeToken(server, token, "api", "write"), { ok: false, error: "invalid_scope" });
  });

  test("the client's grant caps scope even when the person holds more", async () => {
    const { token } = await exchanged(agent, await signIn(), "mcp", "read write");
    assert.deepEqual(await exchangeToken(server, token, "api", "write"), { ok: false, error: "invalid_scope" });
    assert.equal((await exchanged(server, token, "api")).claims.scope, "read");
  });

  test("a downstream client cannot skip the agent by exchanging the person's sign-in token", async () => {
    assert.deepEqual(await exchangeToken(server, await signIn(), "api", "read"), { ok: false, error: "invalid_grant" });
  });

  test("refuses an audience the client is not registered for", async () => {
    assert.deepEqual(await exchangeToken(agent, await signIn(), "api", "read"), { ok: false, error: "invalid_target" });
  });

  test("refuses a sign-in token unless the person named this client in may_act", async () => {
    const forSomeoneElse = await tokens.signIn("priya", "token-service", "other-agent");
    const noConsent = await tokens.signIn("priya", "token-service");
    for (const subject of [forSomeoneElse, noConsent]) {
      assert.deepEqual(await exchangeToken(agent, subject, "mcp", "read"), { ok: false, error: "invalid_grant" });
    }
  });

  test("refuses a token that was issued for another audience", async () => {
    const { token } = await exchanged(agent, await signIn(), "mcp", "read");
    const { token: forApi } = await exchanged(server, token, "api", "read");
    assert.deepEqual(await exchangeToken(server, forApi, "api", "read"), { ok: false, error: "invalid_grant" });
  });

  test("refuses a client with the wrong secret", async () => {
    const wrong = { ...agent, secret: "guess" };
    assert.deepEqual(await exchangeToken(wrong, await signIn(), "mcp", "read"), { ok: false, error: "invalid_client" });
  });

  test("partner: the organisation comes from the trust settings, never from the partner's token", async () => {
    const subject = await partner.signIn("alex", "token-service", "partner-agent");
    const { claims } = await exchanged(partnerAgent, subject, "orders", "orders:write");
    assert.equal(claims.org, "partner-co");
    assert.equal(claims.limit, 500);
    assert.deepEqual(claims.act, { sub: "partner-agent" });
  });

  test("partner: only the client that serves that partner may exchange its tokens", async () => {
    const subject = await partner.signIn("alex", "token-service", "agent");
    assert.deepEqual(await exchangeToken(agent, subject, "mcp"), { ok: false, error: "invalid_grant" });
  });
});
