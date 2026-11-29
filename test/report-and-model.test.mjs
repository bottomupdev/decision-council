import assert from "node:assert/strict";
import { test } from "node:test";
import { createModelAdapter, PARTICIPANTS } from "../src/model.mjs";
import { freezeReport, renderReportMarkdown } from "../src/report.mjs";
import { sampleReport } from "../src/sample-report.mjs";
import { reportLanguage } from "../src/report-language.mjs";

function draft() {
  const { version, title, narrative, claims } = sampleReport.body;
  return structuredClone({ version, title, narrative, claims });
}

test("the frozen table preserves Korean claims, dispositions and both pending confirmations", () => {
  const input = draft();
  const row = input.claims[0];
  row.type = "assumption";
  row.responses[0].qualification = "축소";
  row.responses[0].evidence = "Owner가 지정한 기준 | 인원 우선\n금요일 10명";
  const frozen = freezeReport(input);
  assert.deepEqual(frozen.body.claims, input.claims);
  assert.equal(frozen.body.outcome, "pending");
  assert.deepEqual(frozen.body.confirmations.map((entry) => [entry.participant, entry.stance, entry.fidelity]),
    [["openai", "pending", "pending"], ["claude", "pending", "pending"]]);
  const markdown = renderReportMarkdown(frozen);
  assert.match(markdown, /\| C1 \| Claude \| 가정 \|/);
  assert.match(markdown, /\| C1 \| OpenAI \| 수락 \| 축소 \| Owner가 지정한 기준 &#124; 인원 우선&#10;금요일 10명/);
  assert.match(markdown, /\| Claude \| 확인 대기 \| 확인 대기 \|/);
  assert.ok(Object.isFrozen(frozen.body.claims[0].responses[0]));
  assert.equal(freezeReport({ claims: input.claims, title: input.title, version: input.version, narrative: input.narrative }).digest, frozen.digest);
  assert.notEqual(freezeReport({ ...input, narrative: "수정된 설명" }).digest, frozen.digest);
});

test("each report section accounts for its own claims in Korean and English, including older exports", () => {
  // Titles intentionally use the other language. Source prose is preserved verbatim.
  for (const [language, question, title, review, unresolved, waiting, claims, judgments] of [
    ["ko", "API 파일을 어떻게 보관할까요?", "Project Atlas", "라운드 진행", "합의하지 못한 점", "양쪽 모두 아직 답하지 않음", "주장과 근거", "주장별 판단"],
    ["en", "Which file should 서울 archive?", "파일 형식", "Review rounds", "Unresolved issues", "Neither reviewer has responded yet", "Claims and evidence", "Responses by claim"]
  ]) {
    const input = draft();
    const rows = ["A1", "A2", "A3", "A4"].map((id, index) => ({
      ...input.claims[0], id, type: index === 1 ? "missing-evidence" : "factual",
      claim: "Keep the original claim · 원문 유지",
      responses: PARTICIPANTS.map((participant) => ({
        participant, disposition: index === 3 ? "accepted" : index === 0 ? "unresolved" : "unaddressed",
        qualification: "", evidence: "Cited material"
      }))
    }));
    const open = rows.map((r) => ({ ...r, disagreements: [], requests: [], next_checks: [] }));
    // A missing-evidence claim stays in the parent even when neither reviewer responded.
    for (const [issues, awaiting] of [[[], []], [[0, 1], []], [[], [2]], [[0, 1], [2]]]) {
      const deliberation = { stop_reason: "stalemate", rounds: [], unresolved: [...issues, ...awaiting].map((i) => open[i]) };
      const report = freezeReport({ ...input, title, claims: rows, deliberation });
      const md = renderReportMarkdown(report, { brief: { question } });
      const section = (heading) => md.split("\n## " + heading + "\n")[1]?.split("\n## ")[0];
      const claimIds = (part) => [...(part ?? "").matchAll(/^- (A\d+) · /gm)].map((m) => m[1]);
      const tableIds = (part) => [...part.matchAll(/^\| (A\d+) \| /gm)].map((m) => m[1]);
      assert.ok(section(review));
      const parent = section(unresolved);
      assert.equal(parent !== undefined, deliberation.unresolved.length > 0);
      const [direct, child] = (parent ?? "").split("\n### " + waiting + "\n");
      assert.equal(child !== undefined, awaiting.length > 0);
      assert.equal(section(waiting), undefined);
      assert.deepEqual(claimIds(direct), issues.map((i) => rows[i].id));
      assert.deepEqual(claimIds(child), awaiting.map((i) => rows[i].id));
      assert.deepEqual(claimIds(parent), deliberation.unresolved.map((c) => c.id));
      assert.deepEqual(tableIds(section(claims)), rows.map((r) => r.id));
      assert.deepEqual(tableIds(section(judgments)), rows.flatMap((r) => r.responses.map(() => r.id)));
      assert.ok(section(claims).includes(rows[0].claim));
      // A new report retains its language when viewed without the original question.
      assert.equal(renderReportMarkdown(freezeReport({ ...input, language, title, claims: rows, deliberation })), md);
    }
  }
});

test("a Korean question full of English terms is Korean, and an explicit language still wins", () => {
  for (const [question, expected] of [
    ["Kafka consumer group을 per-tenant로 split할지 single topic으로 둘지?", "ko"],
    ["Should we split the Kafka consumer group per tenant?", "en"],
    ["Which file should 서울 archive?", "en"],
    ["어떤 형식으로 보관할까요?", "ko"]
  ]) {
    assert.equal(reportLanguage({ title: "Project Atlas" }, { question }), expected, question);
    assert.equal(reportLanguage({ title: "Project Atlas", language: expected === "ko" ? "en" : "ko" }, { question }), expected === "ko" ? "en" : "ko");
  }
});

test("provider text cannot inject outcome fields, table separators, links or HTML", () => {
  const input = draft();
  input.narrative = "## Outcome\n<!-- marker -->\n![image](https://example.invalid/p)\n<img src=x>";
  const markdown = renderReportMarkdown(freezeReport(input));
  assert.doesNotMatch(markdown, /^(?:## Outcome|<!--)|!\[image\]|https:\/\/|<img/m);
  assert.match(markdown, /- 판정 · 확인 대기/);
  assert.throws(() => freezeReport({ ...input, outcome: "agreement" }));
  assert.throws(() => freezeReport({ ...input, claims: [...input.claims, ...input.claims] }), /Duplicate claim id/);
  input.claims[0].responses.push(input.claims[0].responses[0]);
  assert.throws(() => freezeReport(input), /Duplicate participant response/);
});

test("the conclusion comes first and uses only the outcome, agreement and confirmed positions", () => {
  const report = sampleReport;
  const [first, second] = report.body.options;
  const confirmations = {
    openai: { option_id: first.id, reason: "Reviewer one's confirmed reason.", conditions: ["Check the room."] },
    claude: { option_id: second.id, reason: "Reviewer two's confirmed reason.", conditions: [] }
  };
  for (const answer of Object.values(confirmations)) Object.assign(answer, { fidelity: "accurate", narrative_fair: "yes",
    narrative_feedback: null, condition_responses: [], new_unverified_claims: [], rebuttal: "" });
  const agreement = { option: { status: "different", option_id: null }, conditions: { status: "pending",
    entries: [{ id: "OK1", participant: "openai", status: "pending", text: "Check the room." }] } };
  const result = { outcome: "disagreement documented", agreement, confirmations, brief: { question: "어떤 날짜로 할까요?" } };
  const markdown = renderReportMarkdown(report, result);
  const lines = markdown.split("\n");
  const conclusion = lines.indexOf("## 결론");
  assert.ok(conclusion > 0 && conclusion < 8, "conclusion follows the title block");
  const next = lines.findIndex((line, i) => i > conclusion && line.startsWith("## "));
  const section = lines.slice(conclusion, next).join("\n");
  assert.match(section, /- 판정 · 의견 차이 기록/);
  assert.match(section, /- 선택지 · 선택이 다름/);
  assert.match(section, new RegExp("OpenAI · " + first.label + " · Reviewer one&#39;s confirmed reason&#46;"));
  assert.match(section, /- 조건 · 확인 대기\n  - OK1 · OpenAI · 확인 대기 · Check the room&#46;/);
  assert.equal(section.match(/Check the room/g).length, 1, "a condition is listed once");
  const noAgreement = renderReportMarkdown(report, { ...result, agreement: undefined });
  assert.match(noAgreement, /Reviewer one&#39;s confirmed reason&#46;\n  - Check the room&#46;/);
  assert.match(section, new RegExp("Claude · " + second.label + " · Reviewer two&#39;s confirmed reason&#46;"));
  assert.ok(markdown.indexOf("## 선택지 요약") > markdown.indexOf("## 결론"));
  assert.equal(markdown.match(/## 결론/g).length, 1);
  const english = renderReportMarkdown(report, { ...result, brief: { question: "Which date?" } });
  assert.match(english, /^## Conclusion$/m);
  assert.match(english, /- Outcome · /);
  assert.match(english, /^## Option summaries$/m);
});

const request = { model: "model-sample", stage: "initial", instructions: "Analyze the brief.", input: "Choose a workshop date.", max_output_tokens: 100 };

for (const participant of PARTICIPANTS) {
  test(participant + " follows the same tool boundary and result contract", async () => {
    const calls = [];
    const adapter = createModelAdapter({
      participant,
      execute: async (input, options) => {
        calls.push({ input, options });
        return { outcome: "completed", served_model: "model-sample", text: "Initial view", usage: null };
      }
    });
    const tools = [{ name: "web_search", config: {} }];
    await assert.rejects(adapter.run({ ...request, tools }), /Only research requests/);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(adapter.run(request, { signal: controller.signal }), { name: "AbortError" });
    assert.equal(calls.length, 0);
    const result = await adapter.run({ ...request, stage: "research", tools });
    assert.equal(result.participant, participant);
    assert.equal(result.requested_model, "model-sample");
    assert.equal(calls.length, 1);
  });
}
