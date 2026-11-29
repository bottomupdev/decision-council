import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCouncil, createDemoModels } from "../src/council.mjs";
import { createRunStore } from "../src/run-store.mjs";
import { argumentKeys, roundDecision, openClaim } from "../src/rounds.mjs";
import { instructions } from "../src/review-contracts.mjs";
import { renderReportMarkdown } from "../src/report.mjs";
import { createEvidenceCollector } from "../src/research.mjs";
import { documentWords, extractHtmlText, extractTextSection } from "../src/html-text.mjs";

const brief = { title: "Format", question: "Which format?", options: ["Markdown", "Text"], settled_decisions: "Keep local copies" };
const sides = ["openai", "claude"];
const argument = { kind: "argument", claim_id: "O1", target_claim_id: "C1", ask: "Explain the unresolved cost assumption." };
function fixture() {
  const claim = (id, side) => ({ id, raised_by: side, type: "assumption", responses: sides.map((participant) => ({ participant, disposition: "unresolved" })) });
  const position = { option_id: "P1", conditions: [] };
  const review = () => ({ position: { ...position }, next_checks: [], remaining_disagreements: [] });
  return { round: 1, maxRounds: 3, claims: [claim("O1", "openai"), claim("C1", "claude")],
    reviews: { openai: review(), claude: review() }, requests: [], drafts: { openai: position, claude: position } };
}
test("round decisions require an open claim and a concrete check within the selected limit", () => {
  for (const [expected, setup] of [
    ["settled", (r) => r.claims.forEach((c) => c.responses.forEach((s) => s.disposition = "accepted"))],
    ["stalemate", () => {}], ["max_rounds", (r) => r.round = 3],
    ["continue", (r) => r.requests.push({ issue_id: "O1", status: "available" })],
    ["stalemate", (r) => r.requests.push({ issue_id: "O1", status: "already_in_evidence" })],
    ["continue", (r) => r.reviews.openai.position.option_id = "P2"],
    ["continue", (r) => r.reviews.openai.next_checks.push(argument)],
    ["stalemate", (r) => { r.reviews.openai.next_checks.push(argument); r.usedArguments = argumentKeys(r.reviews); }]
  ]) { const r = fixture(); setup(r); assert.equal(roundDecision(r), expected); }
});
function configured(change) {
  const result = createDemoModels();
  for (const [side, adapter] of Object.entries(result.adapters)) result.adapters[side] = { async run(request, ...args) {
    const input = JSON.parse(request.input);
    const response = await adapter.run(request, ...args);
    const value = JSON.parse(response.text);
    const outcome = change({ side, stage: request.stage, value, input });
    return outcome ? { outcome, usage: null } : { ...response, text: JSON.stringify(value) };
  } };
  return result;
}
async function until(council, id, phase) {
  for (let i = 0; i < 300; i++) {
    const run = council.get(id);
    if (run.phase === phase) return run;
    await delay(3);
  }
  assert.fail("Expected " + phase + ", got " + JSON.stringify([council.get(id).phase, council.get(id).reason]));
}
function ask({ stage, side, input, value }) {
  if (stage !== "cross_review" || input.round !== 1 || side !== "openai") return;
  value.dispositions.forEach((r) => r.disposition = "conditional");
  value.next_checks.push(argument, { kind: "owner_question", claim_id: "O1", question: "How long must the export survive?" });
}

test("room recommendation separates confirmed attendance, routine booking and an actual approval contingency", async () => {
  for (const grantNeeded of [false, true]) {
    const attendance = "최종 참석 인원은 78명이다.";
    const booking = "오너가 큰 강의실을 예약한다.";
    const grant = "추가 지원금이 승인된다.";
    const council = createCouncil(configured(({ stage, value, input }) => {
      if (stage === "initial") {
        value.claims = [{ type: "missing-evidence", claim: "최종 참석 인원이 확인되지 않았다.", evidence: "초기 명단", evidence_ids: ["E1"] }];
      }
      if (stage === "cross_review" || stage === "confirming") {
        const position = value.position ?? value;
        position.option_id = "P2";
        position.established_facts = [{ text: attendance, evidence_ids: ["S1"] }];
        position.implementation_actions = [booking];
        if (grantNeeded) position.open_premises = [{ text: grant, otherwise_option_id: null }];
      }
      if (stage === "cross_review") {
        for (const row of value.dispositions) Object.assign(row, { disposition: "rebutted", reason: attendance, evidence_ids: ["S1"] });
        value.new_claims.push({ type: "factual", claim: attendance, evidence: "마감 명단", evidence_ids: ["S1"] });
        if (grantNeeded) {
          value.new_claims.push({ type: "missing-evidence", claim: grant, evidence: "지원금 미확정", evidence_ids: [] });
          value.remaining_disagreements.push({ claim_id: (input.reviewer === "openai" ? "O" : "C") + "R1-2", why: "미승인 시 예산이 부족해 권고를 보류한다." });
        }
      }
      if (stage === "confirming") value.condition_responses = input.opposing_conditions.map(({ id }) => ({ condition_id: id, response: "accept" }));
    }));
    const room = { title: "강의실 예약", question: "전원이 착석할 장소는?", options: ["작은 강의실 60석", "큰 강의실 100석"],
      materials: grantNeeded ? "참석 인원은 미정. 큰 강의실에는 지원금이 필요하다." : "참석 인원은 미정. 두 강의실은 예약 가능하고 예산 안에 있다.", maxRounds: 1 };
    const { id } = council.start(council.prepare(room, [{ id: "S1", grade: "owner", text: attendance }]).id);
    const done = await until(council, id, "finished");
    assert.equal(done.outcome, grantNeeded ? "conditional agreement" : "agreement");
    assert.deepEqual(done.agreement.option, { status: "agreed", option_id: "P2" });
    assert.equal(done.agreement.conditions.status, grantNeeded ? "agreed" : "none");
    assert.deepEqual(done.report.body.deliberation.unresolved.map((row) => row.id), done.report.body.claims.filter(openClaim).map((c) => c.id));
    assert.ok(done.report.body.claims.some((c) => c.id === "OR1-1" && c.responses.every((r) => r.disposition === "unaddressed")));
    const md = renderReportMarkdown(done.report, done);
    assert.match(md, /## 권고의 근거로 확인한 사실[^#]*최종 참석 인원은 78명이다&#46; · S1/);
    assert.match(md, /## 실행 계획 · 검토자가 제안한 후속 행동[^#]*오너가 큰 강의실을 예약한다/);
    const section = md.split("\n## 합의하지 못한 점\n")[1].split("\n## ")[0];
    const [issues, awaiting] = section.split("\n### 양쪽 모두 아직 답하지 않음\n");
    const claimIds = (text) => [...text.matchAll(/^- ((?:O|C)R1&#45;\d+) ·/gm)].map((m) => m[1].replace("&#45;", "-")).sort();
    assert.deepEqual(claimIds(issues), grantNeeded ? ["CR1-2", "OR1-2"] : []);
    assert.deepEqual(claimIds(awaiting), ["CR1-1", "OR1-1"]);
    assert.equal(claimIds(section).length, done.report.body.deliberation.unresolved.length);
    assert.equal(md.includes("이 전제가 틀리면"), grantNeeded);
  }
});

test("only shared evidence settles a gap and disjoint citations warrant one cross-check", async () => {
  for (const disposition of ["accepted", "rebutted"]) for (const variant of ["shared", "converge", "disjoint"]) {
    const council = createCouncil(configured(({ stage, side, value, input }) => {
      if (stage === "initial") value.claims[0].type = "missing-evidence";
      if (stage !== "cross_review") return;
      const ids = side === "openai" || variant === "shared" || (variant === "converge" && input.round > 1) ? ["S1"] : ["S2"];
      for (const row of value.dispositions) Object.assign(row, { disposition, evidence_ids: ids,
        gap_answer_ids: disposition === "accepted" ? ids : [] });
      if (input.round === 2) {
        const check = input.rounds[0].reviews[side].next_checks.find((r) => r.claim_id === "C1");
        assert.equal(check.kind, "argument");
        assert.deepEqual(check.evidence_ids, side === "openai" ? ["S2"] : ["S1"]);
      }
    }));
    const { id } = council.start(council.prepare({ ...brief, maxRounds: 3 },
      ["S1", "S2"].map((id) => ({ id, text: id + " count", grade: "owner" }))).id);
    const done = await until(council, id, "finished");
    assert.equal(done.completed_rounds, variant === "shared" ? 1 : 2);
    assert.equal(done.rounds_stop_reason, variant === "disjoint" ? "stalemate" : "settled");
    assert.equal(done.report.body.deliberation.unresolved.length, variant === "disjoint" ? 2 : 0);
    if (variant !== "disjoint") {
      const resolution = { claim_id: "C1", round: done.round, evidence_ids: ["S1"] };
      assert.deepEqual(done.report.body.claims.find((c) => c.id === "C1").resolution, resolution);
      assert.deepEqual(done.report.body.deliberation.rounds.at(-1).resolved_gaps[1], resolution);
      assert.match(renderReportMarkdown(done.report, done), /Gap resolved · C1 ← S1/g);
    }
  }
});

test("a unilateral rebuttal stays visible without a proposed next check", async () => {
  const council = createCouncil(configured(({ stage, value, side }) => {
    if (stage === "cross_review") {
      value.dispositions = value.dispositions.filter((r) => r.claim_id !== "C1" || side === "openai");
      value.dispositions.forEach((r) => r.disposition = "rebutted");
    }
  }));
  const { id } = council.start(council.prepare({ ...brief, maxRounds: 1 }).id);
  const done = await until(council, id, "finished");
  assert.deepEqual(done.report.body.deliberation.unresolved.map((c) => c.id), ["C1"]);
  assert.match(renderReportMarkdown(done.report, done), /No next check specified · Awaiting a reviewer response/);
});

test("a claim skipped in a later round keeps each reviewer's last response and reason", async () => {
  const koBrief = { title: "형식", question: "어떤 형식으로 보관할까요?", options: ["Markdown", "Text"] };
  for (const [variant, input, labels] of [
    ["both", brief, ["Unresolved issues", "Neither reviewer has responded yet", "Carried forward from round 1"]],
    ["one", koBrief, ["합의하지 못한 점", "양쪽 모두 아직 답하지 않음", "1라운드 응답 유지"]]
  ]) {
    const council = createCouncil(configured(({ stage, side, value, input }) => {
      if (stage !== "cross_review") return;
      if (input.round === 1) {
        for (const row of value.dispositions) if (row.claim_id === "O1") Object.assign(row, side === "openai"
          ? { disposition: "accepted", reason: "Round one acceptance reason" } : { disposition: "rebutted", reason: "Round one rebuttal reason" });
        if (side === "claude") value.next_checks.push({ kind: "argument", claim_id: "O1", target_claim_id: "O1", ask: "Show the cost basis." });
        return;
      }
      value.dispositions = value.dispositions.filter((row) => row.claim_id !== "O1" || (variant === "one" && side === "claude"));
      for (const row of value.dispositions) if (row.claim_id === "O1") Object.assign(row, { disposition: "rebutted", reason: "Round two rebuttal reason" });
      if (side === "claude") value.new_claims.push({ type: "assumption", claim: "A late claim.", evidence: "Late note", evidence_ids: [] });
    }));
    const { id } = council.start(council.prepare({ ...input, maxRounds: 3 }).id);
    const done = await until(council, id, "finished");
    assert.equal(done.completed_rounds, 2);
    assert.equal(done.rounds_stop_reason, "stalemate");
    const o1 = done.report.body.claims.find((c) => c.id === "O1");
    assert.deepEqual(o1.responses.map(({ participant, round, disposition, evidence, carried_from_round }) =>
      [participant, round, disposition, evidence, carried_from_round]), [
      ["openai", 2, "accepted", "Round one acceptance reason", 1],
      variant === "both" ? ["claude", 2, "rebutted", "Round one rebuttal reason", 1] : ["claude", 2, "rebutted", "Round two rebuttal reason", undefined]
    ]);
    assert.deepEqual(done.report.body.deliberation.unresolved.map((c) => c.id), ["O1", "CR2-1"]);
    const md = renderReportMarkdown(done.report, done);
    const [issues, awaiting] = md.split("\n## " + labels[0] + "\n")[1].split("\n## ")[0].split("\n### " + labels[1] + "\n");
    assert.match(issues, /^- O1 · /m);
    assert.doesNotMatch(awaiting, /O1/);
    assert.match(awaiting, /^- CR2&#45;1 · /m);
    assert.match(issues, /Round one acceptance reason/);
    assert.equal(issues.includes("Round one rebuttal reason"), variant === "both");
    assert.equal(issues.split(labels[2]).length - 1, variant === "both" ? 2 : 1);
    assert.equal(md.split("\n## ").find((part) => /^(?:주장별 판단|Responses by claim)\n/.test(part)).split(labels[2]).length - 1, variant === "both" ? 2 : 1);
  }
});

test("a carried-forward acceptance settles a claim the other reviewer accepts later", async () => {
  const council = createCouncil(configured(({ stage, side, value, input }) => {
    if (stage !== "cross_review") return;
    if (input.round === 1) {
      for (const row of value.dispositions) if (row.claim_id === "O1" && side === "claude") row.disposition = "conditional";
      if (side === "claude") value.next_checks.push({ kind: "argument", claim_id: "O1", target_claim_id: "O1", ask: "Show the cost basis." });
    } else if (side === "openai") value.dispositions = value.dispositions.filter((row) => row.claim_id !== "O1");
  }));
  const { id } = council.start(council.prepare({ ...brief, maxRounds: 3 }).id);
  const done = await until(council, id, "finished");
  assert.equal(done.completed_rounds, 2);
  assert.equal(done.rounds_stop_reason, "settled");
  assert.deepEqual(done.report.body.deliberation.unresolved, []);
  assert.deepEqual(done.report.body.claims[0].responses.map((r) => [r.disposition, r.carried_from_round]), [["accepted", 1], ["accepted", undefined]]);
});

test("app-generated response notes reach reviewers and the report writer in the brief's language", async () => {
  for (const [input, expected] of [[brief, ["Claim introduced in this round.", "No response in this round."]],
    [{ title: "형식", question: "어떤 형식으로 보관할까요?", options: ["Markdown", "Text"] }, ["이번 라운드에 새로 제기된 주장입니다.", "이번 라운드에 응답이 없습니다."]]]) {
    const notes = [];
    const council = createCouncil(configured(({ stage, side, value, input }) => {
      if (stage === "narrating" || (stage === "cross_review" && input.round === 2)) {
        notes.push(...input.claims.flatMap((c) => c.responses.filter((r) => r.disposition === "unaddressed").map((r) => r.evidence)));
      }
      if (stage !== "cross_review" || input.round !== 1) return;
      if (side === "openai") {
        value.dispositions = value.dispositions.filter((row) => row.claim_id !== "C1");
        value.next_checks.push({ kind: "argument", claim_id: "C1", target_claim_id: "C1", ask: "Explain the criteria." });
      } else value.new_claims.push({ type: "assumption", claim: "A new claim.", evidence: "Note", evidence_ids: [] });
    }));
    const { id } = council.start(council.prepare({ ...input, maxRounds: 2 }).id);
    await until(council, id, "finished");
    assert.deepEqual([...new Set(notes)].sort(), [...expected].sort());
  }
});

test("invalid fallbacks and unsupported established facts cannot produce agreement", async () => {
  for (const [field, item, reason] of [
    ["open_premises", { text: "승인 여부", otherwise_option_id: "P1" }, "premise_must_change_recommendation"],
    ["open_premises", { text: "승인 여부", otherwise_option_id: "unknown" }, "premise_must_change_recommendation"],
    ["established_facts", { text: "승인 완료", evidence_ids: ["S1"] }, "established_fact_needs_evidence"],
    ["established_facts", { text: "승인 완료", evidence_ids: ["S1", "S2"] }, "established_fact_needs_evidence"],
    ["established_facts", { text: "승인 완료", evidence_ids: ["S3"] }, "established_fact_needs_evidence"]
  ]) {
    const council = createCouncil(configured(({ stage, value }) => {
      if (stage === "confirming") value[field] = [item];
    }));
    const { id } = council.start(council.prepare(brief, [{ id: "S1", grade: "git_snapshot", partial: true, text: "partial" },
      { id: "S2", grade: "owner", text: "other evidence" }, { id: "S3", grade: "owner", text: "late", after_last_round: true }]).id);
    const run = await until(council, id, "waiting_for_owner");
    assert.equal(run.slot_failures.openai, reason);
    assert.equal(run.agreement.option.status, "pending");
  }
});

test("reviewers are told which evidence can support an established fact", async () => {
  const seen = {};
  const council = createCouncil(configured(({ stage, input }) => {
    if (stage === "cross_review" || stage === "confirming" || stage === "narrating") seen[stage] = input.evidence;
    if (stage === "initial") assert.ok(input.evidence.every((e) => !("establishes_facts" in e)));
  }));
  const { id } = council.start(council.prepare(brief, [{ id: "S1", grade: "git_snapshot", partial: true, text: "partial" },
    { id: "S2", grade: "app_verified", truncated: true, text: "truncated" }, { id: "S3", grade: "provider_cited", text: "cited" },
    { id: "S4", grade: "owner", text: "complete" }]).id);
  await until(council, id, "finished");
  for (const stage of ["cross_review", "confirming", "narrating"]) {
    assert.deepEqual(Object.fromEntries(seen[stage].filter((e) => /^S\d$/.test(e.id)).map((e) => [e.id, e.establishes_facts])),
      { S1: false, S2: false, S3: false, S4: true }, stage);
  }
});

test("accepting the need for evidence closes only the gap both reviewers verified", async () => {
  for (const variant of ["both", "one", "partial", "followup", "uncited"]) {
    const council = createCouncil(configured(({ stage, side, value }) => {
      if (stage === "initial") value.claims = [{ type: "missing-evidence",
        claim: side === "openai" ? "The room choice requires final attendance." : "The room choice requires a venue quote.",
        evidence: "The brief lists the decision criteria.", evidence_ids: ["E1"] }];
      if (stage !== "cross_review") return;
      for (const row of value.dispositions) {
        row.evidence_ids = ["E1"];
        if (row.claim_id === "O1") {
          if (variant !== "uncited") row.evidence_ids.push("S1");
          if (variant !== "one" || side === "openai") row.gap_answer_ids = ["S1"];
        }
      }
      if (variant === "followup" && side === "claude") {
        value.next_checks.push({ kind: "owner_question", claim_id: "O1", question: "Does this include the organizers?" });
      }
    }));
    const { id } = council.start(council.prepare({ ...brief, maxRounds: 1, materials: "We need attendance and a quote." },
      [{ id: "S1", grade: "git_snapshot", text: "78 attendees", partial: variant === "partial" }]).id);
    if (variant === "uncited") {
      assert.equal((await until(council, id, "waiting_for_owner")).slot_failures.openai, "invalid_gap_answer");
      continue;
    }
    const done = await until(council, id, "finished");
    assert.deepEqual(done.report.body.deliberation.unresolved.map((r) => r.id), variant === "both" ? ["C1"] : ["O1", "C1"]);
    assert.ok(done.report.body.claims.every((c) => c.responses.every((r) => r.disposition === "accepted")));
    assert.equal(done.report.body.claims[0].responses.every((r) => r.gap_answer_ids.includes("S1")), variant === "both");
  }
});


test("a carried gap answer cannot close a gap its reviewer still lists as open", async () => {
  for (const variant of ["skip_disputed", "explicit_disputed", "skip"]) {
    const council = createCouncil(configured(({ stage, side, value, input }) => {
      if (stage === "initial") value.claims = [{ type: "missing-evidence",
        claim: side === "openai" ? "The room choice requires final attendance." : "The room choice requires a venue quote.",
        evidence: "The brief lists the decision criteria.", evidence_ids: ["E1"] }];
      if (stage !== "cross_review") return;
      for (const row of value.dispositions) {
        row.evidence_ids = ["E1"];
        if (row.claim_id !== "O1") continue;
        row.evidence_ids.push("S1");
        if (input.round === 1 && side === "claude") row.disposition = "conditional";
        else row.gap_answer_ids = ["S1"];
      }
      if (input.round === 1 && side === "claude") {
        value.next_checks.push({ kind: "argument", claim_id: "O1", target_claim_id: "O1", ask: "Does S1 count attendance?" });
      }
      if (input.round === 2 && side === "openai") {
        if (variant !== "explicit_disputed") value.dispositions = value.dispositions.filter((row) => row.claim_id !== "O1");
        if (variant !== "skip") value.remaining_disagreements.push({ claim_id: "O1", why: "S1 counts registrations, not attendance." });
      }
    }));
    const { id } = council.start(council.prepare({ ...brief, maxRounds: 2, materials: "We need attendance and a quote." },
      [{ id: "S1", grade: "git_snapshot", text: "78 attendees" }]).id);
    const done = await until(council, id, "finished");
    const o1 = done.report.body.claims.find((c) => c.id === "O1");
    assert.equal(done.completed_rounds, 2, variant);
    assert.equal(Boolean(o1.resolution), variant === "skip", variant);
    assert.equal(done.report.body.deliberation.unresolved.some((c) => c.id === "O1"), variant !== "skip", variant);
    const openai = o1.responses.find((r) => r.participant === "openai");
    assert.equal(openai.carried_from_round, variant === "explicit_disputed" ? undefined : 1, variant);
  }
});

test("owner statements and skipped requests are shared symmetrically, including the report-now path", async () => {
  for (const action of ["answer", "skip", "report_now"]) {
    const inputs = [];
    const council = createCouncil(configured((step) => {
      ask(step);
      if (step.stage === "cross_review" && step.input.round === 2) inputs.push(step.input);
    }));
    const { id } = council.start(council.prepare({ ...brief, maxRounds: 2 }).id);
    const waiting = await until(council, id, "waiting_for_owner");
    assert.equal(waiting.reason, "owner_questions");
    const [q] = waiting.owner_questions;
    council.action(id, { action: action === "report_now" ? action : "answer_questions", action_id: action.replace("_", "-"),
      state_version: waiting.state_version, answers: action === "answer" ? { [q.id]: "Five years" } : {} });
    const done = await until(council, id, "finished");
    if (action === "report_now") { assert.equal(done.rounds_stop_reason, "owner_stopped"); assert.equal(inputs.length, 0); continue; }
    const [a,b] = inputs.map(({ reviewer, ...i }) => i);
    assert.deepEqual(a,b);
    assert.equal(a.brief.settled_decisions, brief.settled_decisions);
    const row = a.evidence_requests.find((r) => r.kind === "owner_question");
    if (action === "answer") assert.deepEqual(a.evidence.find((e) => e.id === row.evidence_id),
      { id: row.evidence_id, text: "Five years", question: q.question, claim_id: q.issue_id, grade: "owner", added_for_round: 2, requested_by: "openai", establishes_facts: true });
    else assert.equal(row.reason, "owner_skipped");
    assert.equal(done.completed_rounds, 2);
  }
});
test("a failed second round keeps the completed pair and can report from it without replay", async () => {
  const council = createCouncil(configured((s) => {
    if (s.stage !== "cross_review") return;
    if (s.input.round === 2 && s.side === "claude") return "provider_error";
    if (s.input.round === 1 && s.side === "openai") {
      s.value.dispositions.forEach((r) => r.disposition = "unresolved");
      s.value.next_checks.push(argument);
    }
  }));
  const { id } = council.start(council.prepare(brief).id);
  const wait = await until(council, id, "waiting_for_owner");
  assert.equal(council.export(id).past_rounds.length, 1);
  assert.equal(wait.can_report_now, true);
  council.action(id, { action: "report_now", action_id: "report", state_version: wait.state_version });
  const done = await until(council, id, "finished");
  assert.equal(done.completed_rounds, 1);
  assert.ok(done.interrupted_round.outputs.openai);
  assert.equal(done.report.body.deliberation.rounds.length, 1);
});
test("material collected after the last completed pair is excluded on every report handoff", async () => {
  for (const stop of ["budget", "owner_stopped", "max_rounds", "settled", "stalemate"]) {
    const council = createCouncil({ ...configured(({ stage, input, side, value }) => {
      if (stage === "cross_review" && input.round === 1 && stop !== "settled") {
        value.dispositions.forEach((r) => r.disposition = stop === "stalemate" && r.claim_id === "C1" ? "accepted" : "unresolved");
        if (stop === "budget" || stop === "owner_stopped") value.next_checks.push(argument);
      }
      if (stage === "cross_review" && input.round === 2 && side === "claude") {
        return stop === "budget" ? "api_budget_exhausted" : "provider_error";
      }
      if (stage === "confirming" || stage === "narrating") assert.ok(input.evidence.every((e) => e.id !== "W1"));
    }), collect: async (run) => {
      run.evidence.push({ id: "W1", grade: "app_verified", text: "Late source", added_for_round: 2 });
      run.evidenceResponses.push({ side: "openai", issue_id: stop === "stalemate" ? "C1" : "O1", evidence_id: "W1", status: "available" });
    } });
    const { id } = council.start(council.prepare({ ...brief, maxRounds: stop === "max_rounds" ? 1 : 2 }).id);
    if (stop === "owner_stopped") {
      const wait = await until(council, id, "waiting_for_owner");
      council.action(id, { action: "report_now", action_id: "stop-round", state_version: wait.state_version });
    }
    const done = await until(council, id, "finished");
    assert.equal(done.rounds_stop_reason, stop);
    assert.equal(done.evidence.find((e) => e.id === "W1").after_last_round, true);
    assert.equal(done.report.body.deliberation.rounds[0].requests[0].after_last_round, true);
    assert.match(renderReportMarkdown(done.report, done), /Obtained after the final round · Awaiting review by both reviewers/);
  }
});

test("a rejected optional pair reservation preserves the base review and both confirmations", async () => {
  const amount = () => 0.001;
  const budget = { status: () => Object.fromEntries(sides.map((s) => [s, { remaining_usd: null }])),
    reserveRun(id) { if (id.endsWith("/round-2")) throw new Error("api_budget_exhausted"); },
    reserveCall: () => "call", settle() {}, releaseRun() {} };
  const council = createCouncil({ ...configured((s) => {
    if (s.stage === "cross_review" && s.side === "openai") {
      s.value.dispositions.forEach((r) => r.disposition = "unresolved"); s.value.next_checks.push(argument);
    }
  }), budget, price: { openai: amount, claude: amount }, estimate: { openai: amount, claude: amount } });
  const { id } = council.start(council.prepare(brief).id);
  const done = await until(council, id, "finished");
  assert.equal(done.rounds_stop_reason, "budget");
  assert.equal(done.calls, 7);
  assert.equal(done.agreement.option.status, "agreed");
  assert.equal(done.report.body.deliberation.rounds.length, 1);
});
test("partial-only acceptance and rebuttal are downgraded, mixed evidence is kept", async () => {
  for (const mixed of [false,true]) {
    const council = createCouncil(configured(({ stage, value }) => {
      if (stage !== "cross_review") return;
      for (const [i, row] of value.dispositions.entries()) {
        row.disposition = i ? "accepted" : "rebutted";
        row.evidence_ids = mixed ? ["S1", "S2"] : ["S1"];
      }
    }));
    const { id } = council.start(council.prepare(brief, [
      { id: "S1", partial: true, grade: "git_snapshot", text: "Partial" },
      { id: "S2", partial: false, grade: "git_snapshot", text: "Complete unit" }]).id);
    const run = await until(council, id, "finished");
    assert.deepEqual(run.report.body.claims.map((c) => c.responses[0].disposition), mixed ? ["rebutted", "accepted"] : ["unresolved", "unresolved"]);
    if (!mixed) {
      assert.equal(run.report.body.claims[0].responses[0].qualification, "partial_excerpt");
      const markdown = renderReportMarkdown(run.report, run);
      assert.match(markdown, /Partial excerpt/);
      const korean = renderReportMarkdown({ body: { ...run.report.body, language: "ko", title: "기록 형식" } }, run);
      assert.match(korean, /일부 발췌/);
      assert.doesNotMatch(korean, /partial excerpt|partial_excerpt/i);
    }
  }
});
test("inaccurate fidelity alone requests revision and expiry preserves the previous report", async () => {
  let now = Date.now();
  for (const change of ["fidelity", "condition"]) {
    const council = createCouncil({ ...configured(({ stage, side, value }) => {
      if (stage === "confirming" && side === "claude") {
        if (change === "fidelity") value.fidelity = "inaccurate";
        else value.open_premises.push({ text: "The format supports the required retention period.", otherwise_option_id: "P2" });
      }
    }), now: () => now });
    const { id } = council.start(council.prepare(brief).id);
    const wait = await until(council, id, "waiting_for_owner");
    assert.equal(wait.reason, change === "fidelity" ? "fidelity_unresolved" : "conditions_pending");
    now += 86_400_000;
    council.expire();
    const done = council.get(id);
    assert.equal(done.outcome, "owner no response");
    assert.equal(done.report.digest, wait.report.digest);
    assert.deepEqual(done.agreement, wait.agreement);
  }
});
test("ledger setup gates all review calls, checkpoints retry independently in stage order", async () => {
  const stages = [];
  let ready = false, failed = false;
  const archive = Object.assign(async () => { stages.push("finished"); }, {
    async open() { if (!ready) throw new Error("offline"); },
    checkpoint(_run, stage) { return async () => {
      if (stage === "cross_review" && !failed) { failed = true; throw new Error("offline"); }
      stages.push(stage);
    }; }
  });
  const council = createCouncil({ ...createDemoModels(), archive });
  const { id } = council.start(council.prepare({ ...brief, ledgerRepo: "example/records" }).id);
  const wait = await until(council, id, "waiting_for_owner");
  assert.equal(wait.calls, 0); assert.equal(wait.reason, "ledger_start_failed");
  ready = true;
  council.action(id, { action: "retry_ledger", action_id: "connect", state_version: wait.state_version });
  const done = await until(council, id, "finished");
  assert.equal(done.calls, 7);
  assert.deepEqual(stages, ["initial", "cross_review", "narrating", "confirming", "finished"]);
});
test("saved exports survive a restart, honor disable and restrict access on POSIX", async () => {
  const dir = await mkdtemp(join(tmpdir(), "council-store-"));
  const store = createRunStore(dir);
  const council = createCouncil({ ...createDemoModels(), saveResult: (r) => store.save(r) });
  const { id } = council.start(council.prepare(brief).id);
  const done = await until(council, id, "finished");
  const file = join(dir, id + ".json");
  assert.equal(JSON.parse(await readFile(file, "utf8")).report.digest, done.report.digest);
  if (process.platform !== "win32") {
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
  }
  store.configure(false);
  assert.equal(createRunStore(dir).status().enabled, false);
  const second = council.start(council.prepare(brief).id);
  await until(council, second.id, "finished");
  await assert.rejects(readFile(join(dir, second.id + ".json")), { code: "ENOENT" });
});
test("document checks handle distinctive CJK phrases, entities, duplicate headings and Markdown", () => {
  const phrases = ["대체 텍스트", "접근성을 지원"].map(documentWords);
  const page = "# 참고\n## 이미지\n대체 텍스트를 입력\n## 다른 절\nA &amp; B\n## 이미지\n대체 텍스트를 입력하면 접근성을 지원합니다.";
  const chosen = extractTextSection(page.normalize("NFD"), "이미지", phrases);
  assert.ok(chosen.distinctive);
  assert.ok(chosen.text.normalize("NFC").includes("접근성을"));
  assert.equal(extractTextSection(page + "\n## 이미지\n대체 텍스트 접근성을 지원", "이미지", phrases).ambiguous_heading, true);
  assert.equal(extractHtmlText("<h2>A</h2>A &amp; &#66; &nbsp; C", null, "A").text, "A & B C");
  assert.equal(extractTextSection("plain document", "page", []).page_level, true);
  assert.equal(extractTextSection("# Title\n## Alpha\nspecific matching phrase\n## Beta\nspecific matching phrase", "Alpha", ["specific matching phrase"]).distinctive, false);
});
test("nested sections, 80% overlap and equivalent URLs reuse evidence while genuinely larger sections survive", async () => {
  const text = "alpha beta gamma delta epsilon zeta eta theta iota kappa";
  const url = "https://docs.example.org/file";
  const check = async (old, fetched, heading = "Detail", phrases = ["alpha beta gamma"], foundHeading = heading) => {
    const run = { round: 1, controller: new AbortController(), brief: { publicApproved: true, domains: {} }, claims: [{ id: "C1", type: "missing-evidence" }],
      evidenceRequests: { openai: 0, claude: 0 }, candidates: [{ id: "W36", url }], evidence: [old],
      outputs: { cross_review: { openai: { next_checks: [{ kind: "evidence", claim_id: "C1", source_id: "W36", section_heading: heading, required_phrases: phrases }] }, claude: { next_checks: [] } } } };
    await createEvidenceCollector(async () => foundHeading.startsWith("<") ? { url, ...extractHtmlText(foundHeading, null, heading, phrases) } : { url, text: fetched, section_heading: foundHeading, page_level: heading === "Page" })(run);
    return run.evidenceResponses[0];
  };
  const old = { id: "S5", text, url: url + "?utm_source=sample" };
  for (const row of [await check(old, "alpha beta gamma"), await check(old, text.replace("iota kappa", "lambda omega")),
    await check({ ...old, url: url + "/other" }, text.toUpperCase()), await check(old, text + " this is the larger page", "Page")]) {
    assert.equal(row.status, "already_in_evidence"); assert.equal(row.evidence_id, "S5");
  }
  assert.equal((await check({ ...old, text: "alpha beta gamma", partial: true }, text)).status, "available");
  assert.equal((await check(old, text, "Detail", ["alpha beta gamma"], "Wrong heading")).reason, "section_not_found");
  for (const metadata of [{ partial: true }, { truncated: true }, { focused: true }, { section_heading: "Nested" }, { grade: "provider_cited" }]) {
    assert.equal((await check({ ...old, ...metadata, text: "Other material" }, text, "Page")).status, "available");
  }
  assert.equal((await check(old, text, "Detail", ["alpha beta gamma"],
    "<h2>Detail</h2><p>alpha beta gamma</p><h2>Other</h2><p>alpha beta gamma</p>")).reason, "section_not_relevant");
  assert.equal((await check(old, text, "Detail", ["in"])).reason, "section_required");
  assert.equal((await check(old, text, "Requested heading", ["generic"])).reason, "section_required");
});
test("all review instructions preserve the brief language, fixed identifiers and owner decision", () => {
  for (const rule of Object.values(instructions)) {
    assert.equal(rule.includes("needs-owner"), rule === instructions.cross_review);
    assert.match(rule, /language of the brief/); assert.match(rule, /owner decides/); assert.match(rule, /settled_decisions/);
  }
});

test("a new claim can obtain evidence for round three without reopening settled claims", async () => {
  const council = createCouncil({ ...configured((s) => {
    if (s.stage !== "cross_review") return;
    if (s.input.round === 1 && s.side === "openai") {
      s.value.dispositions.forEach((r) => r.disposition = "unresolved");
      s.value.next_checks.push(argument);
    }
    if (s.input.round === 2 && s.side === "claude") {
      s.value.new_claims.push({ type: "missing-evidence", claim: "Check the export unit", evidence: "Pending section", evidence_ids: [] });
      s.value.next_checks.push({ kind: "evidence", claim_id: "CR2-1", source_id: "W1", section_heading: "Exports", required_phrases: ["entire export unit"] });
    }
    if (s.input.round === 3) {
      s.value.dispositions = s.value.dispositions.filter((r) => r.claim_id === "CR2-1");
      assert.deepEqual(s.input.rounds.map((r) => r.round), [1,2]);
      assert.ok(s.input.evidence.some((e) => e.requested_by === "claude" && e.added_for_round === 3));
    }
  }), research: async (_run, side) => side === "openai" ? { candidates: [{ id: "OW1", url: "https://example.org/export", title: "Export" }] } : {},
  collect: createEvidenceCollector(async (url) => ({ url, section_heading: "Exports", text: "Keep the entire export unit." })) });
  const { id } = council.start(council.prepare({ ...brief, research: "web" }).id, [], { scope: "agenda" });
  const done = await until(council, id, "finished");
  assert.equal(done.round, 3);
  assert.equal(done.rounds_stop_reason, "max_rounds");
  assert.equal(done.calls, 11);
  assert.ok(done.report.body.claims.find((c) => c.id === "O1").responses.every((r) => r.round === 2 && r.disposition === "accepted"));
});
test("failure confirming a revision still exposes the previous version and both of its confirmations", async () => {
  const council = createCouncil(configured(({ stage, value, side, input }) => {
    if (stage !== "confirming" || side !== "claude") return;
    if (input.report.body.version === "r1") value.fidelity = "inaccurate";
    else return "timeout";
  }));
  const { id } = council.start(council.prepare(brief).id);
  const first = await until(council, id, "waiting_for_owner");
  council.action(id, { action: "revise", action_id: "next-version", state_version: first.state_version });
  const second = await until(council, id, "waiting_for_owner");
  assert.equal(second.reason, "model_stage_failed");
  assert.equal(second.report.digest, first.report.digest);
  assert.deepEqual(second.confirmations, first.confirmations);
  assert.equal(council.export(id).pending_report.body.version, "r2");
});
