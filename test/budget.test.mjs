import assert from "node:assert/strict";
import { mkdtemp, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createBudgetStore, micros } from "../src/budget.mjs";
import { createCouncil, createDemoModels } from "../src/council.mjs";
import { createApiModels } from "../src/providers.mjs";
import { createResearch } from "../src/research.mjs";

test("budget reservations survive a restart, exclude competing calls, and retain unknown spend", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dc-budget-"));
  const file = join(directory, "budget.sqlite");
  let time = 1000;
  let first, second;
  try {
    first = createBudgetStore(file, () => time);
    second = createBudgetStore(file, () => time);
    first.setLimits({ openai: 1, claude: 0.35 });
    assert.throws(() => first.reserveRun("too-expensive", { openai: micros(0.5), claude: micros(0.5) }), /api_budget_exhausted/);
    assert.equal(second.status().openai.reserved_usd, 0);
    first.reserveRun("run", { openai: micros(0.4), claude: micros(0.2) });
    assert.equal(second.reserveCall("openai", micros(0.61)), null);
    assert.equal(second.reserveCall("claude", micros(0.16)), null);
    const call = first.reserveCall("openai", micros(0.3), "run", micros(0.2));
    assert.ok(call);
    second.settle(call, micros(0.14));
    assert.equal(first.status().openai.used_usd, 0.14);
    assert.equal(first.status().openai.reserved_usd, 0.2);
    assert.equal(second.reserveCall("openai", micros(0.7)), null);
    const uncertain = second.reserveCall("openai", micros(0.6));
    assert.ok(uncertain);
    assert.throws(() => first.setLimits({ claude: 0.1, openai: 2 }), /budget_in_use/);
    assert.equal(first.status().openai.limit_usd, 1);
    first.close(); first = undefined;
    second.close(); second = undefined;
    time += 60 * 60_000 + 1;
    first = createBudgetStore(file, () => time);
    assert.equal(first.status().openai.reserved_usd, 0.2);
    assert.equal(first.status().claude.reserved_usd, 0.2);
    first.releaseRun("run");
    const { openai, claude } = first.status();
    assert.deepEqual(openai, { limit_usd: 1, used_usd: 0.14, uncertain_usd: 0.6, reserved_usd: 0, remaining_usd: 0.26 });
    assert.equal(claude.remaining_usd, 0.35);
    assert.equal(first.reserveCall("openai", micros(0.27)), null);
    const active = first.reserveCall("openai", micros(0.1));
    assert.throws(() => first.resetUsage(), /budget_in_use/);
    first.settle(active, 0);
    assert.deepEqual(first.resetUsage().openai, { limit_usd: 1, used_usd: 0, uncertain_usd: 0, reserved_usd: 0, remaining_usd: 1 });
    first.close(); first = undefined;
    first = createBudgetStore(file, () => time);
    assert.equal(first.status().openai.remaining_usd, 1);
    first.setLimits({ openai: null });
    const uncapped = first.reserveCall("openai", micros(0.25));
    assert.ok(uncapped);
    assert.throws(() => first.setLimits({ openai: 0.1 }), /budget_in_use/);
    first.settle(uncapped, micros(0.2));
    assert.equal(first.setLimits({ openai: 0.25 }).openai.remaining_usd, 0.05);
  } finally {
    first?.close();
    second?.close();
    await rm(file, { force: true });
    await rmdir(directory);
  }
});

test("opening a pre-versioned budget preserves its existing reservations", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dc-budget-migration-"));
  const file = join(directory, "budget.sqlite");
  let store;
  try {
    const legacy = new DatabaseSync(file);
    try {
      legacy.exec(`
        CREATE TABLE budget_hold (
          id TEXT PRIMARY KEY, provider TEXT NOT NULL, run_id TEXT, amount INTEGER NOT NULL, expires INTEGER NOT NULL
        );
        INSERT INTO budget_hold VALUES ('old-call', 'openai', NULL, 250000, 3000);
      `);
    } finally { legacy.close(); }
    let time = 1000;
    store = createBudgetStore(file, () => time);
    assert.equal(store.status().openai.reserved_usd, 0.25);
    time = 3001;
    assert.equal(store.status().openai.reserved_usd, 0);
    assert.equal(store.status().openai.uncertain_usd, 0.25);
  } finally {
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("opening an existing budget releases dead run holds and conservatively settles dead calls", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dc-budget-owners-"));
  const file = join(directory, "budget.sqlite");
  const current = createBudgetStore(file);
  let reopened;
  try {
    current.reserveRun("live", { openai: micros(0.05) });
    current.reserveRun("abandoned", { openai: micros(0.15) });
    const call = current.reserveCall("openai", micros(0.17));
    const fixture = new DatabaseSync(file);
    try {
      fixture.prepare("UPDATE budget_hold SET owner_pid = ?, owner_instance = 'dead' WHERE id IN (?, ?)").run(process.pid + 1, "abandoned/openai", call);
    } finally { fixture.close(); }
    reopened = createBudgetStore(file, Date.now, () => false);
    assert.equal(reopened.status().openai.reserved_usd, 0.05);
    assert.equal(reopened.status().openai.uncertain_usd, 0.17);
    assert.throws(() => reopened.resetUsage(), /budget_in_use/);
    current.releaseRun("live");
    assert.equal(reopened.resetUsage().openai.uncertain_usd, 0);
  } finally {
    reopened?.close();
    current.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a recycled PID cannot keep an expired process instance's reservations", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dc-budget-pid-"));
  const file = join(directory, "budget.sqlite");
  let time = 1000;
  const budget = createBudgetStore(file, () => time, () => true);
  try {
    budget.reserveRun("previous", { openai: micros(0.15) });
    const call = budget.reserveCall("openai", micros(0.1));
    const fixture = new DatabaseSync(file);
    try {
      fixture.prepare("UPDATE budget_hold SET owner_instance = 'previous-process' WHERE id IN (?, ?)").run("previous/openai", call);
    } finally { fixture.close(); }
    assert.equal(budget.status().openai.reserved_usd, 0.25);
    time += 120_001;
    assert.equal(budget.status().openai.reserved_usd, 0);
    assert.equal(budget.status().openai.uncertain_usd, 0.1);
  } finally {
    budget.close();
    await rm(directory, { recursive: true, force: true });
  }
});

const brief = { title: "Budget fixture", question: "Choose a reporting format", options: ["Markdown", "JSON"],
  research: "web" };
const approval = { scope: "question", question: "What formats are used for reports?" };

function setup(budget) {
  const { models, adapters: demo } = createDemoModels();
  const { price, estimate } = createApiModels({ OPENAI_API_KEY: "fixture", ANTHROPIC_API_KEY: "fixture" });
  const calls = [];
  const adapters = Object.fromEntries(Object.entries(demo).map(([side, adapter]) => [side, { async run(request, ...args) {
    calls.push([side, request.stage, request.tools[0]?.config.limit]);
    if (request.stage === "research") return { outcome: "completed", text: JSON.stringify({ memo: "", checks: [{ id: "Q1",
      question: "Does Markdown support links?", decision_effect: "Links affect the format choice.", answer: "Markdown supports links.",
      sources: ["https://example.org/links"], next_query: null }] }),
      usage: { input_tokens: 100, output_tokens: 100, web_search_requests: 1 },
      sources: [{ url: "https://example.org/links", cited: true, excerpt: null, title: "Source" }] };
    const result = await adapter.run(request, ...args);
    return { ...result, usage: { input_tokens: 100, output_tokens: 100, web_search_requests: null } };
  } }]));
  const research = createResearch({ price, read: async (url) => ({ url, text: "Source text" }) });
  const council = createCouncil({ models, adapters, price, estimate, budget, research });
  return { council, calls };
}

async function complete(council, id) {
  for (let index = 0; index < 100; index++) {
    const run = council.get(id);
    if (run.phase === "finished") return run;
    await delay(5);
  }
  assert.fail("Run did not finish");
}

test("the base reserve covers reviews whose upstream drafts expand later request inputs", async () => {
  const budget = createBudgetStore(":memory:");
  try {
    const { adapters: demo, models } = createDemoModels();
    const cost = ({ input_tokens, output_tokens }) => (input_tokens + 5 * output_tokens) / 1_000_000;
    const quote = ({ inputBytes, outputTokens }) => cost({ input_tokens: inputBytes, output_tokens: outputTokens });
    const adapters = Object.fromEntries(Object.entries(demo).map(([side, adapter]) => [side, { async run(request, ...args) {
      const response = await adapter.run(request, ...args);
      const value = JSON.parse(response.text);
      if (request.stage === "initial") value.reason = "Detailed decision rationale. ".repeat(600);
      return { ...response, text: JSON.stringify(value), usage: { input_tokens: Buffer.byteLength(JSON.stringify(request)) + 1024,
        output_tokens: request.max_output_tokens, web_search_requests: null } };
    } }]));
    const council = createCouncil({ adapters, models, price: { openai: cost, claude: cost }, estimate: { openai: quote, claude: quote }, budget });
    const draft = council.prepare({ ...brief, research: "none" });
    budget.setLimits(draft.base_reserve_usd);
    const done = await complete(council, council.start(draft.id).id);
    assert.equal(done.calls, 7);
    assert.equal(done.outcome, "agreement");
  } finally { budget.close(); }
});

test("tight cumulative budgets protect basic review and skip optional search", async () => {
  const budget = createBudgetStore(":memory:");
  try {
    const { council, calls } = setup(budget);
    const draft = council.prepare(brief);
    budget.setLimits({ openai: 0.01 });
    assert.throws(() => council.start(draft.id, [], approval), /api_budget_exhausted/);
    assert.deepEqual(calls, []);
    budget.setLimits(Object.fromEntries(Object.entries(draft.base_reserve_usd)
      .map(([provider, amount]) => [provider, amount + 0.02])));
    const { id } = council.start(draft.id, [], approval);
    const done = await complete(council, id);
    assert.equal(done.calls, 7);
    assert.equal(done.outcome, "agreement");
    assert.equal(done.research.openai.stop_reason, "api_budget_exhausted");
    assert.equal(done.research.claude.stop_reason, "api_budget_exhausted");
    assert.equal(council.start(draft.id).id, id);
    assert.equal(budget.status().openai.used_usd, 0.0048);
    assert.equal(budget.status().claude.used_usd, 0.0072);
    assert.equal(budget.status().openai.reserved_usd, 0);
  } finally { budget.close(); }
});

test("a cap on one provider can skip its searches while the other provider runs and records usage", async () => {
  const budget = createBudgetStore(":memory:");
  try {
    const { council, calls } = setup(budget);
    const draft = council.prepare(brief);
    assert.ok(draft.base_reserve_usd.openai > 0);
    assert.ok(draft.base_reserve_usd.claude > 0);
    budget.setLimits({ openai: draft.base_reserve_usd.openai + 0.02 });
    const done = await complete(council, council.start(draft.id, [], approval).id);
    assert.equal(done.calls, 8);
    assert.equal(done.research.openai.stop_reason, "api_budget_exhausted");
    assert.equal(done.research.claude.stop_reason, "decision_questions_answered");
    assert.deepEqual(calls.filter(([, stage]) => stage === "research"), [["claude", "research", 1]]);
    const state = budget.status();
    assert.equal(state.openai.used_usd, 0.0048);
    assert.equal(state.claude.used_usd, 0.0196);
    assert.equal(state.claude.remaining_usd, null);
  } finally { budget.close(); }
});

test("one sufficient source ends hosted research even when both budgets could afford more", async () => {
  const budget = createBudgetStore(":memory:");
  try {
    budget.setLimits({ openai: 50, claude: 50 });
    const { council, calls } = setup(budget);
    const { id } = council.start(council.prepare(brief).id, [], approval);
    const done = await complete(council, id);
    assert.equal(done.calls, 9);
    assert.deepEqual(calls.filter(([, stage]) => stage === "research"), [["openai", "research", 1], ["claude", "research", 1]]);
    assert.equal(done.evidence.filter(({ grade }) => grade === "app_verified").length, 1);
    assert.equal(done.research.openai.stop_reason, "decision_questions_answered");
    assert.equal(done.research.claude.stop_reason, "decision_questions_answered");
    assert.equal(budget.status().openai.used_usd, 0.016);
    assert.equal(budget.status().claude.used_usd, 0.0196);
  } finally { budget.close(); }
});

test("model budgets ignore and preserve retired search charges in existing databases", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dc-old-budget-"));
  const file = join(directory, "budget.sqlite");
  const budget = createBudgetStore(file);
  const oldDb = new DatabaseSync(file);
  try {
    oldDb.exec("INSERT INTO budget VALUES ('brave', 1000000, 20000, 1000)");
    budget.setLimits({ openai: 1, claude: 2 });
    budget.settle(budget.reserveCall("openai", 50000), 40000);
    assert.deepEqual(Object.keys(budget.status()).sort(), ["claude", "openai"]);
    assert.throws(() => budget.setLimits({ brave: 1 }), /invalid_budget/);
    assert.equal(budget.resetUsage().openai.used_usd, 0);
    const old = oldDb.prepare("SELECT used, uncertain FROM budget WHERE provider = 'brave'").get();
    assert.equal(old.used, 20000);
    assert.equal(old.uncertain, 1000);
  } finally {
    oldDb.close();
    budget.close();
    await rm(file, { force: true });
    await rmdir(directory);
  }
});
