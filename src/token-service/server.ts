// Token service: the identity provider's token endpoint with OAuth 2.0 Token Exchange (RFC 8693).
//
// A client presents a subject token (the person) and authenticates as itself (the actor). The
// result names both: `sub` is the person, `act` is the actor chain. It is valid for one audience,
// carries only scope that the person, the client and the request all allow, and expires in minutes.

import { createServer, type IncomingMessage } from "node:http";
import { randomUUID } from "node:crypto";
import { createRemoteJWKSet, decodeJwt, exportJWK, generateKeyPair, jwtVerify, SignJWT, type CryptoKey } from "jose";
import { basicAuth, listen, readBody, sendJson } from "../http.ts";
import type { Claims, Issuer } from "../identity.ts";

export const TOKEN_EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange";
export const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";

const STRICT = { algorithms: ["ES256"], requiredClaims: ["sub", "exp", "iat", "jti"] };

export interface Person {
  scope: string[];
  /** Extra claims for this person's sign-in token, e.g. a limit a partner vouches for. */
  claims?: Record<string, unknown>;
}

export interface Client {
  secret: string;
  /** Audiences this client may request tokens for. */
  audiences: string[];
  /** Upper bound on the scope of any token this client receives. */
  scope: string[];
  /**
   * The client's own audience, when it is also a resource server (e.g. an MCP server).
   * It may exchange tokens issued for that audience.
   */
  resource?: string;
  /** Issuer of a partner whose people this client may act for. */
  partner?: string;
}

/** A partner identity provider whose sign-in tokens this service accepts. */
export interface Partner extends Issuer {
  /** The organisation the partner may speak for. Set here, never taken from its tokens. */
  org: string;
  /** Claims carried from the partner's token into the exchanged token. */
  carry: string[];
}

export interface TokenServiceOptions {
  /** Audience of sign-in tokens meant for exchange at this service. */
  name: string;
  people: Record<string, Person>;
  clients?: Record<string, Client>;
  partners?: Partner[];
  lifetimeSeconds?: number;
}

export interface TokenService extends Issuer {
  name: string;
  /**
   * Stands in for a person signing in. Real deployments get this token from their sign-in flow.
   * `mayAct` records the person's consent for one client to act for them (RFC 8693 `may_act`).
   */
  signIn(person: string, audience: string | string[], mayAct?: string): Promise<string>;
  close(): Promise<void>;
}

class OAuthError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, description: string) {
    super(description);
    this.status = status;
    this.code = code;
  }
}

export async function startTokenService(options: TokenServiceOptions): Promise<TokenService> {
  const { name, people, clients = {}, partners = [], lifetimeSeconds = 300 } = options;
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const kid = randomUUID();
  const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid, alg: "ES256", use: "sig" }] };
  const partnerKeys = new Map(partners.map((p) => [p.issuer, createRemoteJWKSet(new URL(p.jwksUrl))]));
  let issuer = "";

  const sign = (claims: Omit<Claims, "iss" | "iat" | "exp" | "jti">, seconds: number) =>
    signToken(privateKey, kid, issuer, claims, seconds);

  const server = createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/.well-known/jwks.json") return sendJson(res, 200, jwks);
      if (req.method === "POST" && req.url === "/token") return sendJson(res, 200, await exchange(req));
      sendJson(res, 404, { error: "not_found" });
    } catch (error) {
      if (error instanceof OAuthError) {
        return sendJson(res, error.status, { error: error.code, error_description: error.message });
      }
      sendJson(res, 500, { error: "server_error" });
    }
  });

  async function exchange(req: IncomingMessage) {
    const client = authenticate(req);
    const form = new URLSearchParams(await readBody(req));
    if (form.get("grant_type") !== TOKEN_EXCHANGE)
      throw new OAuthError(400, "unsupported_grant_type", "Only token exchange is supported");
    const subjectToken = form.get("subject_token");
    if (!subjectToken || form.get("subject_token_type") !== ACCESS_TOKEN_TYPE) {
      throw new OAuthError(400, "invalid_request", "subject_token of type access_token is required");
    }
    const audience = form.get("audience");
    if (!audience) throw new OAuthError(400, "invalid_request", "audience is required");
    if (!client.config.audiences.includes(audience)) {
      throw new OAuthError(400, "invalid_target", `${client.id} may not request tokens for ${audience}`);
    }

    const { subject, partner } = await verifySubject(subjectToken, client.id, client.config);
    const requested = form.has("scope") ? (form.get("scope") ?? "").split(" ").filter(Boolean) : null;
    const held = new Set((subject.scope ?? "").split(" ").filter(Boolean));
    const scope = (requested ?? [...held]).filter((s) => held.has(s) && client.config.scope.includes(s));
    if (scope.length === 0)
      throw new OAuthError(400, "invalid_scope", "No requested scope is allowed for this client and subject");

    const claims: Omit<Claims, "iss" | "iat" | "exp" | "jti"> = {
      sub: subject.sub,
      aud: audience,
      scope: scope.join(" "),
      act: subject.act ? { sub: client.id, act: subject.act } : { sub: client.id },
    };
    if (partner) {
      claims.org = partner.org;
      for (const name of partner.carry) if (subject[name] !== undefined) claims[name] = subject[name];
    }
    return {
      access_token: await sign(claims, lifetimeSeconds),
      issued_token_type: ACCESS_TOKEN_TYPE,
      token_type: "Bearer",
      expires_in: lifetimeSeconds,
      scope: claims.scope,
    };
  }

  function authenticate(req: IncomingMessage): { id: string; config: Client } {
    const credentials = basicAuth(req);
    const config = credentials ? clients[credentials.id] : undefined;
    if (!credentials || !config || config.secret !== credentials.secret) {
      throw new OAuthError(401, "invalid_client", "Client authentication failed");
    }
    return { id: credentials.id, config };
  }

  // A client may exchange a token issued for the client itself, or a sign-in token that names the
  // client in `may_act`, from this service or from the one partner the client serves. Nothing else.
  async function verifySubject(
    token: string,
    clientId: string,
    client: Client,
  ): Promise<{ subject: Claims; partner?: Partner }> {
    const result = await verifySignature(token, client);
    const { subject } = result;
    const issuedForClient = client.resource !== undefined && audiences(subject).includes(client.resource);
    if (!issuedForClient && subject.may_act?.sub !== clientId) {
      throw new OAuthError(400, "invalid_grant", `${subject.sub} has not authorised ${clientId} to act for them`);
    }
    return result;
  }

  async function verifySignature(token: string, client: Client): Promise<{ subject: Claims; partner?: Partner }> {
    let iss: string | undefined;
    try {
      iss = decodeJwt(token).iss;
    } catch {
      throw new OAuthError(400, "invalid_grant", "subject_token is not a JWT");
    }
    try {
      if (iss === issuer) {
        const audience = client.resource ? [name, client.resource] : [name];
        const { payload } = await jwtVerify(token, publicKey, { issuer, audience, ...STRICT });
        return { subject: payload as Claims };
      }
      const partner = partners.find((p) => p.issuer === iss);
      const keys = partner && partnerKeys.get(partner.issuer);
      if (partner && keys && client.partner === partner.issuer) {
        const { payload } = await jwtVerify(token, keys, { issuer: partner.issuer, audience: name, ...STRICT });
        return { subject: payload as Claims, partner };
      }
    } catch {
      throw new OAuthError(400, "invalid_grant", "subject_token failed verification");
    }
    throw new OAuthError(400, "invalid_grant", "subject_token is not accepted from this client");
  }

  const listening = await listen(server);
  issuer = listening.url;

  return {
    issuer,
    jwksUrl: `${issuer}/.well-known/jwks.json`,
    name,
    async signIn(person, audience, mayAct) {
      const found = people[person];
      if (!found) throw new Error(`Unknown person: ${person}`);
      const claims: Omit<Claims, "iss" | "iat" | "exp" | "jti"> = {
        ...found.claims,
        sub: person,
        aud: audience,
        scope: found.scope.join(" "),
      };
      if (mayAct) claims.may_act = { sub: mayAct };
      return sign(claims, 900);
    },
    close: listening.close,
  };
}

function audiences(claims: Claims): string[] {
  return Array.isArray(claims.aud) ? claims.aud : claims.aud ? [claims.aud] : [];
}

async function signToken(
  key: CryptoKey,
  kid: string,
  issuer: string,
  claims: Omit<Claims, "iss" | "iat" | "exp" | "jti">,
  seconds: number,
): Promise<string> {
  return new SignJWT({ ...claims })
    .setProtectedHeader({ alg: "ES256", kid, typ: "at+jwt" })
    .setIssuer(issuer)
    .setIssuedAt()
    .setExpirationTime(`${seconds}s`)
    .setJti(randomUUID())
    .sign(key);
}
