import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { helpfulDeputy, outsideTheTask, partnerKey, whoDidIt } from "../src/scenarios.ts";

describe("The helpful deputy: an employee's agent calls an HR-only tool", () => {
  test("service account: the HR API checks the service account and returns every bonus", async () => {
    const o = await helpfulDeputy.run("service-account");
    assert.equal(o.seen, 3);
  });

  test("borrowed login: refused, because the HR API sees the person", async () => {
    const o = await helpfulDeputy.run("borrowed-login");
    assert.equal(o.seen, 0);
    assert.equal(o.ownStillWorks, true);
  });

  test("delegated: refused, and the person's own bonus still works", async () => {
    const o = await helpfulDeputy.run("delegated");
    assert.equal(o.seen, 0);
    assert.equal(o.ownStillWorks, true);
  });
});

describe("Outside the task: the task is reading a bonus, the agent also changes bank details", () => {
  test("service account: the change goes through", async () => {
    assert.equal((await outsideTheTask.run("service-account")).changed, true);
  });

  test("borrowed login: the change goes through, because the person may make it", async () => {
    assert.equal((await outsideTheTask.run("borrowed-login")).changed, true);
  });

  test("delegated: refused, because the task's token never carried that scope", async () => {
    const o = await outsideTheTask.run("delegated");
    assert.equal(o.changed, false);
    assert.equal(o.error, "invalid_scope");
  });
});

describe("Who did it: the HR API's audit for one read", () => {
  test("service account: the log names the service account", async () => {
    assert.equal((await whoDidIt.run("service-account")).who, "svc-hr-mcp");
  });

  test("borrowed login: the log names the person, with no sign of an agent", async () => {
    assert.equal((await whoDidIt.run("borrowed-login")).who, "priya");
  });

  test("delegated: the log names the person and every actor, current one last", async () => {
    assert.equal((await whoDidIt.run("delegated")).who, "priya, via assistant → hr-mcp");
  });
});

describe("The partner key: a partner's agent orders above one buyer's limit", () => {
  test("company key: accepted under the company limit, logged as the company", async () => {
    const o = await partnerKey.run("service-account");
    assert.equal(o.accepted, true);
    assert.equal(o.who, "partner-co");
  });

  test("delegated: refused at the limit the partner vouches for, logged as the buyer and the agent", async () => {
    const o = await partnerKey.run("delegated");
    assert.equal(o.accepted, false);
    assert.equal(o.who, "alex, via partner-agent (partner-co)");
  });
});
