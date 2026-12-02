// Client side of RFC 8693 token exchange.

import { basicHeader } from "../http.ts";
import { ACCESS_TOKEN_TYPE, TOKEN_EXCHANGE } from "./server.ts";

export interface ClientCredentials {
  tokenUrl: string;
  id: string;
  secret: string;
}

export type Exchanged = { ok: true; token: string } | { ok: false; error: string };

export async function exchangeToken(
  client: ClientCredentials,
  subjectToken: string,
  audience: string,
  scope?: string,
): Promise<Exchanged> {
  const form = new URLSearchParams({
    grant_type: TOKEN_EXCHANGE,
    subject_token: subjectToken,
    subject_token_type: ACCESS_TOKEN_TYPE,
    audience,
  });
  if (scope) form.set("scope", scope);
  const res = await fetch(client.tokenUrl, {
    method: "POST",
    headers: {
      Authorization: basicHeader(client.id, client.secret),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form,
  });
  const body = (await res.json()) as { access_token?: string; error?: string };
  return res.ok && body.access_token
    ? { ok: true, token: body.access_token }
    : { ok: false, error: body.error ?? "error" };
}
