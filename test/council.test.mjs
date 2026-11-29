import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createCouncil, createDemoModels } from "../src/council.mjs";
import { createApiModels } from "../src/providers.mjs";
import { renderReportMarkdown } from "../src/report.mjs";
import { bindReport } from "../src/ledger.mjs";
import { createEvidenceCollector } from "../src/research.mjs";

const brief = { title: "일정 검토", question: "언제 열까요?", criteria: "참석자 수", options: ["월요일", "금요일"], materials: "월요일 11명" };
async function until(council, id, phase) {
  for (let index = 0; index < 200; index++) {
    const run = council.get(id);
    if (run.phase === phase) return run;
    await delay(5);
  }
  assert.fail("Council did not reach " + phase);
}

test("basic Council makes seven calls, preserves independence, and accepts either narrator", async () => {
  const digests = [];
  for (const narrator of ["openai", "claude"]) {
    const { adapters, models } = createDemoModels();
    const calls = [];
    const instrumented = Object.fromEntries(Object.entries(adapters).map(([side, adapter]) =>
      [side, { run: (request, ...args) => { calls.push([side, request]); return adapter.run(request, ...args); } }]));
    const council = createCouncil({ adapters: instrumented, models });
    const prepared = council.prepare({ ...brief, narrator });
    assert.equal(calls.length, 0);
    const { id } = council.start(prepared.id);
    assert.equal(council.start(prepared.id).id, id);
    const result = await until(council, id, "finished");
    assert.equal(result.calls, 7);
    assert.equal(result.outcome, "agreement");
    assert.equal(result.report.body.outcome, "pending");
    assert.equal(result.report.body.provisional.option_id, "P1");
    digests.push(result.confirmation_digest);
    assert.equal(calls[4][0], narrator);
    assert.deepEqual(JSON.parse(calls[0][1].input), JSON.parse(calls[1][1].input));
    assert.ok(!JSON.parse(calls[0][1].input).drafts);
    assert.deepEqual(JSON.parse(calls[5][1].input).report, JSON.parse(calls[6][1].input).report);
  }
  assert.ok(digests[0]);
  assert.equal(digests[0], digests[1]);
});

test("failed slot retry preserves the completed side and does not duplicate approvals", async () => {
  const configured = createDemoModels();
  const original = configured.adapters.claude;
  const initial = [];
  configured.adapters.claude = { run(request, ...args) {
    if (request.stage === "initial") {
      initial.push(request);
      if (initial.length === 1) return { outcome: "output_limit", usage: null };
    }
    return original.run(request, ...args);
  } };
  const council = createCouncil(configured);
  const { id } = council.start(council.prepare(brief).id);
  const waiting = await until(council, id, "waiting_for_owner");
  assert.deepEqual(waiting.slots, { openai: "succeeded", claude: "failed" });
  const action = { action_id: "one", action: "retry", state_version: waiting.state_version };
  council.action(id, action);
  council.action(id, action);
  assert.throws(() => council.action(id, { ...action, action_id: "two" }), /version_conflict/);
  assert.equal((await until(council, id, "finished")).calls, 8);
  assert.equal(initial.length, 2);
  assert.equal(initial[0].input, initial[1].input);
  assert.ok(initial[1].max_output_tokens > initial[0].max_output_tokens);
});

test("cross review identifies the reviewer, records omissions, and downgrades unsupported factual acceptance", async () => {
  const configured = createDemoModels();
  for (const [side, adapter] of Object.entries(configured.adapters)) configured.adapters[side] = { async run(request, ...args) {
    const response = await adapter.run(request, ...args);
    const value = JSON.parse(response.text);
    if (request.stage === "initial") value.claims[0].type = "factual";
    if (request.stage === "cross_review") {
      const input = JSON.parse(request.input);
      assert.equal(input.reviewer, side);
      assert.ok(input.drafts[side]);
      value.dispositions = side === "openai" ? value.dispositions.filter(({ claim_id }) => claim_id.startsWith("C")) : [];
    }
    return { ...response, text: JSON.stringify(value) };
  } };
  const council = createCouncil(configured);
  const { id } = council.start(council.prepare(brief).id);
  const done = await until(council, id, "finished");
  assert.deepEqual(done.report.body.claims.map(({ responses }) => responses.map(({ disposition }) => disposition)),
    [["unaddressed", "unaddressed"], ["unresolved", "unaddressed"]]);
  const markdown = renderReportMarkdown(done.report, done);
  assert.match(markdown, /첫 입장과 변화/);
  assert.match(markdown, /미응답/);
});

test("narrative objections require a new report binding and a second objection keeps the result pending", async () => {
  const configured = createDemoModels();
  const original = configured.adapters.claude;
  configured.adapters.claude = { async run(request, ...args) {
    const response = await original.run(request, ...args);
    if (request.stage !== "confirming") return response;
    const value = JSON.parse(response.text);
    value.narrative_fair = "no";
    value.narrative_feedback = { passage: "실행 계획", reason: "계획에서 검토에 필요한 승인 절차가 빠졌습니다." };
    return { ...response, text: JSON.stringify(value) };
  } };
  const council = createCouncil(configured);
  const { id } = council.start(council.prepare(brief).id);
  const first = await until(council, id, "waiting_for_owner");
  assert.equal(first.reason, "fidelity_unresolved");
  assert.equal(first.outcome, "pending");
  assert.equal(first.confirmations.claude.fidelity, "accurate");
  assert.match(renderReportMarkdown(first.report, first), /설명·계획 수정 요청/);
  council.action(id, { action: "revise", action_id: "revise", state_version: first.state_version });
  const second = await until(council, id, "waiting_for_owner");
  assert.equal(second.reason, "fidelity_unresolved");
  assert.equal(second.available.revise, true);
  assert.equal(second.outcome, "pending");
  assert.equal(second.calls, 10);
  assert.notEqual(second.report.digest, first.report.digest);
  assert.ok(Object.values(second.confirmations).every(({ report_digest }) => report_digest === second.report.digest));
  assert.equal(council.export(id).report_revisions[0].report.digest, first.report.digest);
  council.action(id, { action: "revise", action_id: "revision-three", state_version: second.state_version });
  const third = await until(council, id, "finished");
  assert.equal(third.report.body.version, "r3");
  assert.equal(third.outcome, "execution incomplete");
});

test("a JSON export while Ledger is saving already contains the report verification key", async () => {
  let finishArchive;
  const waiting = new Promise((resolve) => { finishArchive = resolve; });
  let archivedCommitment;
  const council = createCouncil({ ...createDemoModels(), async archive(run) {
    await waiting;
    archivedCommitment = bindReport({ runId: run.id, reportVersion: run.report.body.version, reportDigest: run.report.digest, key: run.recordKey });
  } });
  const { id } = council.start(council.prepare({ ...brief, ledgerRepo: "example/ledger" }).id);
  try {
    const finished = await until(council, id, "finished");
    assert.equal(finished.record, "saving");
    assert.equal(finished.report_binding_key, undefined);
    const exported = council.export(id);
    assert.match(exported.report_binding_key, /^[a-f\d]{64}$/);
    const expected = bindReport({ runId: id, reportVersion: exported.report.body.version, reportDigest: exported.report.digest,
      key: Buffer.from(exported.report_binding_key, "hex") });
    finishArchive();
    for (let i = 0; i < 100 && council.get(id).record === "saving"; i++) await delay(5);
    assert.equal(council.get(id).record, "complete");
    assert.equal(archivedCommitment, expected);
    assert.equal(council.export(id).report_binding_key, exported.report_binding_key);
  } finally { finishArchive(); }
});

test("cancelling during model calls ignores their late results", async () => {
  const configured = createDemoModels();
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const calls = [];
  for (const [side, adapter] of Object.entries(configured.adapters)) configured.adapters[side] = { async run(request) {
    calls.push(request.stage);
    await blocked;
    return adapter.run(request);
  } };
  const council = createCouncil(configured);
  const started = council.start(council.prepare(brief).id);
  const run = council.get(started.id);
  assert.equal(run.phase, "initial");
  council.action(run.id, { action: "cancel", action_id: "cancel-live", state_version: run.state_version });
  release();
  for (let i = 0; i < 100 && council.export(run.id).attempts.length < 2; i++) await delay(5);
  const cancelled = council.export(run.id);
  assert.equal(cancelled.phase, "cancelled");
  assert.deepEqual(cancelled.outputs.initial, {});
  assert.deepEqual(calls, ["initial", "initial"]);
  assert.equal(cancelled.attempts.length, 2);
});

test("a deadline records a timeout even when the adapter rejects immediately on abort", async () => {
  const configured = createDemoModels();
  let timedOut = false;
  configured.adapters.claude = { run(_request, { signal }) {
    return new Promise((_, reject) => signal.addEventListener("abort", () => {
      timedOut = true;
      reject(signal.reason);
    }, { once: true }));
  } };
  const council = createCouncil({ ...configured, timeout: 20 });
  const { id } = council.start(council.prepare(brief).id);
  const waiting = await until(council, id, "waiting_for_owner");
  assert.equal(timedOut, true);
  assert.deepEqual(waiting.slots, { openai: "succeeded", claude: "failed" });
  assert.equal(waiting.slot_failures.claude, "timeout");
  assert.equal(council.export(id).attempts.find(({ side }) => side === "claude").outcome, "timeout");
});

test("confirmation binds both providers to the same report and limits condition responses to the opponent", async () => {
  const configured = createDemoModels();
  const adapters = {};
  for (const side of ["openai", "claude"]) {
    const original = configured.adapters[side];
    adapters[side] = { async run(request, ...args) {
      const result = await original.run(request, ...args);
      const input = JSON.parse(request.input);
      const value = JSON.parse(result.text);
      if (request.stage === "cross_review") value.position.open_premises = [{ text: "Condition from " + side, otherwise_option_id: null }];
      if (request.stage === "confirming") {
        const opponent = side === "openai" ? "claude" : "openai";
        assert.equal(input.reviewer, side);
        assert.deepEqual(input.opposing_conditions.map((item) => item.participant), [opponent]);
        assert.deepEqual(request.schema.properties.report_digest.enum, [input.report_binding.report_digest]);
        assert.deepEqual(request.schema.properties.condition_responses.items.properties.condition_id.enum, input.opposing_conditions.map(({ id }) => id));
        value.open_premises = [{ text: "Condition from " + side, otherwise_option_id: null }];
      }
      return { ...result, text: JSON.stringify(value) };
    } };
  }
  const council = createCouncil({ ...configured, adapters });
  const { id } = council.start(council.prepare(brief).id);
  const pending = await until(council, id, "waiting_for_owner");
  assert.equal(pending.outcome, "conditions pending");
  assert.deepEqual(pending.confirmations.claude.condition_responses, [{ condition_id: "OK1", response: "unknown" }]);
  assert.deepEqual(pending.report.body.positions.map(({ participant, conditions }) => [participant, conditions[0].text]),
    [["openai", "Condition from openai · 불충족 시 권고 보류"], ["claude", "Condition from claude · 불충족 시 권고 보류"]]);
  council.action(id, { action: "finish", action_id: "leave-pending", state_version: pending.state_version });
  const partial = await until(council, id, "finished");
  assert.deepEqual(partial.agreement, pending.agreement);
  assert.equal(partial.outcome, "conditions pending");
  assert.equal(partial.calls, 7);
});

test("a changed condition needs a fresh response from its opponent against the same confirmations", async () => {
  const configured = createDemoModels();
  const checked = [];
  let staleBinding = true;
  for (const side of ["openai", "claude"]) {
    const original = configured.adapters[side];
    configured.adapters[side] = { async run(request, ...args) {
      const response = await original.run(request, ...args);
      const input = JSON.parse(request.input);
      const value = JSON.parse(response.text);
      if (request.stage === "cross_review" && side === "claude") value.position.open_premises = [{ text: "모바일과 데스크톱이 모두 지원된다.", otherwise_option_id: "P2" }];
      if (request.stage === "confirming" && side === "claude") value.open_premises = [{ text: "모바일과 데스크톱이 모두 지원된다.", otherwise_option_id: null }];
      if (request.stage === "confirming" && side === "openai") value.condition_responses = [{ condition_id: "CK1", response: "reject" }];
      if (request.stage === "checking_conditions") {
        checked.push({ side, targets: input.opposing_conditions, binding: input.report_binding });
        if (staleBinding) value.confirmation_digest = "wrong binding";
      }
      return { ...response, text: JSON.stringify(value) };
    } };
  }
  const council = createCouncil(configured);
  const { id } = council.start(council.prepare(brief).id);
  const pending = await until(council, id, "waiting_for_owner");
  assert.equal(pending.outcome, "conditions pending");
  assert.equal(pending.reason, "conditions_pending");
  assert.equal(pending.available.check_conditions, 1);
  assert.deepEqual(pending.agreement.option, { status: "agreed", option_id: "P1" });
  const revised = { id: "CF1", participant: "claude", text: "모바일과 데스크톱이 모두 지원된다. · 불충족 시 권고 보류", changed: true, status: "pending" };
  assert.deepEqual(pending.agreement.conditions, { status: "pending", entries: [revised] });
  assert.match(renderReportMarkdown(pending.report, pending), /CF1 · Claude · 확인 대기 · 모바일과 데스크톱이 모두 지원된다/);

  const check = { action: "check_conditions", action_id: "check", state_version: pending.state_version };
  council.action(id, check);
  council.action(id, check);
  const failed = await until(council, id, "waiting_for_owner");
  assert.equal(failed.slot_failures.openai, "confirmation_digest_mismatch");
  assert.deepEqual(failed.agreement, pending.agreement);
  staleBinding = false;
  council.action(id, { action: "retry", action_id: "retry", state_version: failed.state_version });
  const done = await until(council, id, "finished");
  assert.deepEqual(checked, Array.from({ length: 2 }, () => ({ side: "openai", targets: [{ id: "CF1", text: revised.text }],
    binding: { report_digest: pending.report.digest, confirmation_digest: pending.confirmation_digest } })));
  assert.deepEqual(done.agreement.conditions, { status: "agreed", entries: [{ ...revised, status: "accepted" }] });
  assert.equal(done.outcome, "conditional agreement");
  assert.equal(done.report.digest, pending.report.digest);
  assert.deepEqual(done.conditions_unreviewed.claude, []);
});

test("unchanged rejected conditions do not erase a shared option", async () => {
  const configured = createDemoModels();
  for (const side of ["openai", "claude"]) {
    const original = configured.adapters[side];
    configured.adapters[side] = { async run(request, ...args) {
      const response = await original.run(request, ...args);
      const value = JSON.parse(response.text);
      if (side === "claude" && ["cross_review", "confirming"].includes(request.stage)) (value.position ?? value).open_premises = [{ text: "필수 형식을 내보낼 수 있다.", otherwise_option_id: null }];
      if (side === "openai" && request.stage === "confirming") value.condition_responses = [{ condition_id: "CK1", response: "reject" }];
      return { ...response, text: JSON.stringify(value) };
    } };
  }
  const council = createCouncil(configured);
  const { id } = council.start(council.prepare(brief).id);
  const result = await until(council, id, "finished");
  assert.equal(result.outcome, "disagreement documented");
  assert.deepEqual(result.agreement.option, { status: "agreed", option_id: "P1" });
  assert.equal(result.agreement.conditions.status, "disputed");
  assert.equal(result.agreement.conditions.entries[0].status, "rejected");
  assert.equal(result.calls, 7);
});

test("direct API adapters normalize both providers and avoid automatic fallback", async () => {
  const calls = [];
  const { adapters, models } = createApiModels({ OPENAI_API_KEY: "fake", ANTHROPIC_API_KEY: "fake" }, async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url, body });
    return Response.json(url.includes("openai")
      ? { model: body.model, status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "{}" }] }] }
      : { model: body.model, stop_reason: "end_turn", content: [{ type: "text", text: "{}" }] });
  });
  for (const side of ["openai", "claude"]) {
    const output = await adapters[side].run({ model: models[side], stage: "initial", instructions: "review", input: "test",
      max_output_tokens: 100, schema: { type: "object" } });
    assert.equal(output.outcome, "completed");
  }
  assert.equal(calls[0].body.store, false);
  assert.equal(calls[0].body.text.format.strict, true);
  assert.equal(calls[1].body.output_config.format.type, "json_schema");
  assert.ok(!("fallbacks" in calls[1].body));
  for (const filters of [{}, { blocked_domains: ["example.org"] }]) {
    await adapters.openai.run({ model: models.openai, stage: "research", instructions: "review", input: "test",
      max_output_tokens: 100, tools: [{ name: "web_search", config: { limit: 1, filters } }] });
  }
  assert.ok(!("filters" in calls[2].body.tools[0]));
  assert.deepEqual(calls[3].body.tools[0].filters, { blocked_domains: ["example.org"] });
});

test("Anthropic credit exhaustion pauses research and retry keeps the other provider's work", async () => {
  let hasCredits = false;
  let rejection = "Your credit balance is too low to access the Anthropic API.";
  const api = createApiModels({ OPENAI_API_KEY: "fake", ANTHROPIC_API_KEY: "fake" }, async () =>
    Response.json({ error: { type: "invalid_request_error", message: rejection } }, { status: 400 }));
  const request = { model: api.models.claude, stage: "initial", instructions: "review", input: "test", max_output_tokens: 100 };
  assert.equal((await api.adapters.claude.run(request)).outcome, "provider_credits_exhausted");
  rejection = "Other invalid request";
  assert.equal((await api.adapters.claude.run(request)).outcome, "invalid_request");

  const researches = [];
  const council = createCouncil({ ...createDemoModels(), async research(run, side) {
    researches.push(side);
    return side === "claude" && !hasCredits ? { failure: "provider_credits_exhausted" } : { evidence: [] };
  } });
  const { id } = council.start(council.prepare({ ...brief, research: "web" }).id, [], { scope: "question", question: "Public question" });
  const waiting = await until(council, id, "waiting_for_owner");
  assert.equal(waiting.reason, "provider_credits_exhausted");
  assert.equal(waiting.outcome, "pending");
  hasCredits = true;
  council.action(id, { action_id: "funded", action: "retry", state_version: waiting.state_version });
  assert.equal((await until(council, id, "finished")).outcome, "agreement");
  assert.deepEqual(researches, ["openai", "claude", "claude"]);
});

test("unverified convergence remains pending until the owner acts and offers no recheck without new evidence", async () => {
  const configured = createDemoModels();
  const original = configured.adapters.claude;
  configured.adapters.claude = { async run(request, ...args) {
    const result = await original.run(request, ...args);
    const input = JSON.parse(request.input);
    const value = JSON.parse(result.text);
    if (request.stage === "cross_review" ) value.position.option_id = "P2";
    if (request.stage === "confirming" && input.report.body.version === "r1") {
      value.new_unverified_claims.push({ text: "An unverified fact could change the conclusion", would_change_decision_if_true: true });
    }
    return { ...result, text: JSON.stringify(value) };
  } };
  const council = createCouncil(configured);
  const { id } = council.start(council.prepare(brief).id);
  const waiting = await until(council, id, "waiting_for_owner");
  assert.equal(waiting.reason, "unverified_position_change");
  assert.equal(waiting.calls, 7);
  assert.equal(waiting.outcome, "pending");
  assert.equal(waiting.available.recheck, undefined);
  assert.throws(() => council.action(id, { action_id: "recheck-r2", action: "recheck", state_version: waiting.state_version }), /invalid_action/);
  council.action(id, { action_id: "keep-partial", action: "finish", state_version: waiting.state_version });
  const end = await until(council, id, "finished");
  assert.equal(end.calls, 7);
  assert.equal(end.report.digest, waiting.report.digest);
  assert.equal(end.outcome, "execution incomplete");
});

test("new evidence advances both reviewers before the first report and preserves every round", async () => {
  const configured = createDemoModels();
  const candidate = { id: "OW1", url: "https://docs.example.org/addendum", title: "New decision evidence", state: "discovered" };
  const inputs = [];
  for (const [side, adapter] of Object.entries(configured.adapters)) configured.adapters[side] = { async run(request, ...args) {
    const result = await adapter.run(request, ...args);
    if (request.stage === "initial" && side === "claude") {
      const value = JSON.parse(result.text);
      value.claims[0].type = "missing-evidence";
      return { ...result, text: JSON.stringify(value) };
    }
    if (request.stage !== "cross_review") return result;
    const input = JSON.parse(request.input);
    inputs.push(input);
    if (input.round > 1 || side !== "openai") return result;
    const value = JSON.parse(result.text);
    value.next_checks = [{ kind: "evidence", claim_id: "C1", source_id: input.candidates[0].id,
      section_heading: "Options", required_phrases: ["decision source"] }];
    return { ...result, text: JSON.stringify(value) };
  } };
  let reads = 0;
  const council = createCouncil({ ...configured,
    research: async (_run, side) => side === "openai" ? { candidates: [candidate] } : {},
    collect: createEvidenceCollector(async (url, _policy, _signal, { sectionHeading }) => {
      assert.equal(url, candidate.url);
      assert.equal(sectionHeading, "Options");
      reads++;
      return { url, text: "A newly retrieved decision source", section_heading: "Options" };
    })
  });
  const start = () => council.start(council.prepare({ ...brief, research: "web" }).id, [], { scope: "agenda" }).id;
  const id = start();
  const done = await until(council, id, "finished");
  assert.equal(done.round, 2);
  assert.equal(done.calls, 9);
  assert.equal(done.rounds_stop_reason, "stalemate");
  assert.equal(done.report.body.version, "r1");
  assert.equal(reads, 1);
  for (const round of [1, 2]) {
    const pair = inputs.filter((i) => i.round === round).map(({ reviewer, ...input }) => input);
    assert.equal(pair.length, 2);
    assert.deepEqual(pair[0], pair[1]);
    assert.equal(pair[0].rounds.length, round - 1);
    if (round === 2) {
      assert.equal(pair[0].evidence_requests[0].status, "available");
      assert.equal(pair[0].evidence.find((e) => e.id === "W1").added_for_round, 2);
    }
  }
  assert.match(renderReportMarkdown(done.report, done), /합의하지 못한 점/);
  assert.equal(done.report.body.deliberation.unresolved.length, 1);
});

test("snapshot selections are private per initial draft and get common IDs after both drafts", async () => {
  const configured = createDemoModels();
  const models = {};
  const inputs = {};
  for (const side of ["openai", "claude"]) {
    const original = configured.adapters[side];
    models[side] = { run(request, ...args) {
      const input = JSON.parse(request.input);
      inputs[side + "-" + request.stage] = input;
      if (request.stage === "research") return { outcome: "completed", usage: null,
        text: JSON.stringify({ terms: [], file_ids: [side === "openai" ? "G1" : "G2"] }) };
      return original.run(request, ...args);
    } };
  }
  const council = createCouncil({ ...configured, adapters: models });
  const snapshot = { root: "fixture", revision: "a".repeat(40), paths: ["a.md", "b.md"] };
  const prepared = council.prepare({ ...brief, repositoryResearch: true, snapshot },
    ["a.md", "b.md"].map((path, index) => ({ id: "G" + (index + 1), grade: "git_snapshot", path, text: path, revision: snapshot.revision })));
  const { id } = council.start(prepared.id);
  const end = await until(council, id, "finished");
  assert.equal(end.calls, 9);
  assert.equal(end.mode, "private");
  assert.deepEqual(inputs["openai-initial"].evidence.map((row) => row.id), ["E1", "openai-G1"]);
  assert.deepEqual(inputs["claude-initial"].evidence.map((row) => row.id), ["E1", "claude-G2"]);
  assert.deepEqual(inputs["claude-cross_review"].evidence.map((row) => row.id), ["E1", "S1", "S2"]);
  assert.ok(inputs["claude-cross_review"].evidence.every((row) => !("side" in row)));
});

test("capacity preserves a completed result until a recoverable export exists", async () => {
  const council = createCouncil({ ...createDemoModels(), memoryBudget: 4 * 1024 * 1024 });
  const first = council.start(council.prepare(brief).id);
  await until(council, first.id, "finished");
  const second = council.prepare(brief);
  assert.throws(() => council.start(second.id), /capacity/);
  assert.ok(council.export(first.id).report);
  assert.notEqual(council.start(second.id).id, first.id);
  assert.equal(council.get(first.id), undefined);
});
