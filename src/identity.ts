// Token claims and verification shared by every API that accepts delegated tokens.

import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";

/** RFC 8693 actor claim. The outermost actor is the current one; nested actors acted before it. */
export interface Actor {
  sub: string;
  act?: Actor;
}

export interface Claims extends JWTPayload {
  sub: string;
  scope?: string;
  act?: Actor;
  /** RFC 8693 authorized actor: who the subject allows to act for them. */
  may_act?: { sub: string };
  /** Partner organisation the subject belongs to (B2B). */
  org?: string;
  /** Order limit the partner vouches for (B2B). */
  limit?: number;
}

/** Where to find an issuer's signing keys. */
export interface Issuer {
  issuer: string;
  jwksUrl: string;
}

export type Verify = (token: string) => Promise<Claims>;

/** Verifies signature, issuer, audience and expiry. Throws if any check fails. */
export function verifier({ issuer, jwksUrl }: Issuer, audience: string): Verify {
  const keys = createRemoteJWKSet(new URL(jwksUrl));
  return async (token) => {
    const { payload } = await jwtVerify(token, keys, {
      issuer,
      audience,
      algorithms: ["ES256"],
      requiredClaims: ["sub", "exp", "iat", "jti"],
    });
    return payload as Claims;
  };
}

export function scopesOf(claims: Pick<Claims, "scope">): Set<string> {
  return new Set((claims.scope ?? "").split(" ").filter(Boolean));
}

/** Actors from first to current, e.g. ["assistant", "hr-mcp"]. */
export function actorsOf(claims: Pick<Claims, "act">): string[] {
  const actors: string[] = [];
  for (let actor = claims.act; actor; actor = actor.act) actors.unshift(actor.sub);
  return actors;
}

/** Audit form of who acted: "priya", or "priya, via assistant → hr-mcp". */
export function whoActed(claims: Pick<Claims, "sub" | "act">): string {
  const actors = actorsOf(claims);
  return actors.length ? `${claims.sub}, via ${actors.join(" → ")}` : claims.sub;
}
