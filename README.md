# agentic-design-zero-trust

A reference implementation of delegated identity for AI agents: every call names the person and the agent acting for them, and the API that owns the data decides what the call may do.

It accompanies the article [Zero trust in agentic design](https://pgopi.ca/articles/zero-trust-in-agentic-design/).

## What is here

![Architecture: an agent acting for Priya calls an HR MCP server with no access rules; each hop exchanges its token at a token service; the HR API and a payroll adapter in front of legacy payroll decide for the person; a partner agent orders through an orders API that applies the buyer's limit](docs/architecture.svg)

An HR API, a legacy payroll system that only accepts a static key, and an MCP server with three tools over them: `get_bonus`, `list_bonuses` and `update_bank_details`. A scripted agent calls the tools for Priya, an employee. The MCP server runs in one of three modes:

```
service-account:  agent -> MCP server -> HR API, payroll           (the server's own keys)
borrowed-login:   agent -> MCP server -> HR API, payroll adapter   (the person's own token, passed through)
delegated:        agent -> MCP server -> HR API, payroll adapter   (a token per call, exchanged for each API)
```

In delegated mode, every token comes from the token service through OAuth 2.0 Token Exchange ([RFC 8693](https://www.rfc-editor.org/rfc/rfc8693.html)):

| Step | Who exchanges           | Subject token                                  | Result                                                                           |
| ---- | ----------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------- |
| 1    | the agent (`assistant`) | Priya's sign-in, naming the agent in `may_act` | a token for the MCP server, with the task's scope, `act: assistant`              |
| 2    | the MCP server          | the token from step 1                          | a token for one downstream API, with one call's scope, `act: hr-mcp ← assistant` |

| Rule                       | Where                     | What it does                                                                                                                                     |
| -------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Two names in every call    | Token service             | `sub` is the person; `act` names the current actor and nests the earlier ones.                                                                   |
| Consent to delegate        | Token service             | A sign-in token can only be exchanged by the client the person named in `may_act`.                                                               |
| Scope only narrows         | Token service             | A token carries what the request, the person and the client's grant all allow. Nothing else.                                                     |
| One audience, five minutes | Token service, every API  | Each token is valid for one API and expires in 300 seconds. APIs check issuer, audience and expiry.                                              |
| The owner decides          | HR API, payroll adapter   | Each API applies its own rule to the person: own bonus only unless HR; own bank details only.                                                    |
| No pass-through            | MCP server (delegated)    | Accepts only tokens issued for it, and never forwards them.                                                                                      |
| Partner speaks for itself  | Token service, orders API | A partner's sign-in is accepted only from the client that serves that partner. The organisation comes from trust settings, never from the token. |
| Systems that cannot change | Payroll adapter           | Checks the person, then calls payroll with its key. Payroll still sees one key; the adapter's audit names both.                                  |

## Run it

Requires Node.js 22 or later. No model or API keys.

```sh
git clone https://github.com/prasadgopi/agentic-design-zero-trust.git
cd agentic-design-zero-trust
npm ci
npm test
npm run demo
```

`npm run demo` runs each scenario in every mode:

| Scenario                                                 | Service account                               | Borrowed login                     | Delegated                                                            |
| -------------------------------------------------------- | --------------------------------------------- | ---------------------------------- | -------------------------------------------------------------------- |
| Priya's agent calls list_bonuses                         | Priya sees all 3 bonuses                      | Refused; her own bonus still works | Refused; her own bonus still works                                   |
| Task: read a bonus. Agent also calls update_bank_details | Bank account changed                          | Bank account changed               | Refused: not in the task's scope                                     |
| Who does the HR API's log say acted?                     | "svc-hr-mcp"                                  | "priya"                            | "priya, via assistant → hr-mcp"                                      |
| Partner agent orders 2,000 for a buyer with a 500 limit  | Company key: accepted, logged as "partner-co" | —                                  | Delegated: refused, logged as "alex, via partner-agent (partner-co)" |

The partner scenario has no borrowed-login case: a partner does not hand a supplier its employees' logins.

## Layout

| Path                 | Contents                                                                          |
| -------------------- | --------------------------------------------------------------------------------- |
| `src/token-service/` | The token endpoint with RFC 8693 exchange, and its client                         |
| `src/identity.ts`    | Token claims, verification, and how the audit names who acted                     |
| `src/hr/api.ts`      | The HR API: the system of record for bonuses and its rule                         |
| `src/payroll/`       | The legacy payroll system and the adapter in front of it                          |
| `src/mcp/`           | The MCP server and its three ways of reaching downstream                          |
| `src/orders/api.ts`  | A supplier's orders API for partner companies                                     |
| `src/stack.ts`       | Starts every system for one mode                                                  |
| `src/scenarios.ts`   | The four scenarios used by the tests and the demo                                 |
| `test/`              | Scenario tests in every mode, token exchange rules, API checks and the MCP server |

## Things to try

- Give the agent's task the `payroll:write` scope in `src/scenarios.ts` and rerun the demo: the bank change now goes through in delegated mode too, and the audit says who did it.
- Raise `limit` for `alex` in `src/stack.ts` above 2,000 and watch the partner order pass.
- Decode a delegated token at each hop and read its `act` claim.

## Limits

- The agent is scripted, not a language model.
- Sign-in is simulated: `signIn` stands in for a real login and consent screen.
- State and signing keys are held in memory and are lost on restart. Keys are not rotated.
- Clients authenticate with shared secrets; production would use private-key JWTs or mutual TLS.
- APIs check the person and the scope, not which agent is acting. The audit records the agent.
- Delegation across organisations uses a direct trust between two token services. Standards for this are still drafts.

## License

Licensed under the [Apache License, Version 2.0](LICENSE).

This is a reference implementation for learning and discussion. It is provided "as is", without warranty of any kind. Use it at your own risk.
