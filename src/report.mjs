import { reportCopy, reportLanguage } from "./report-language.mjs";
import { createHash } from "node:crypto";
import { z } from "zod";
import { PARTICIPANTS, reviewerRole, rolesSchema } from "./model.mjs";
import { resolutionLabel, responseNote, deliberationSections, conclusionRows, scopeLabels, researchEndLabel } from "./review-results.mjs";

const LABELS = Object.freeze({ openai: "OpenAI", claude: "Claude" });
const text = z.string().refine((value) => value.trim().length > 0, "Expected substantive text");
export const implementationPlanSchema = z.strictObject({
  option_id: z.string(),
  steps: z.array(z.strictObject({ phase: z.string(), deliverable: z.string(), role: z.string().nullable(),
    pass_criteria: z.string(), evidence_ids: z.array(z.string()) }))
});
const claimSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z][A-Za-z0-9._-]{0,39}$/),
  raised_by: z.enum(PARTICIPANTS),
  type: z.enum(["factual", "missing-evidence", "assumption", "priority"]),
  claim: text,
  evidence: text,
  evidence_ids: z.array(z.string()).default([]),
  resolution: z.strictObject({ claim_id: z.string(), evidence_ids: z.array(z.string()), round: z.number().int().positive() }).optional(),
  responses: z.array(z.strictObject({
    participant: z.enum(PARTICIPANTS), round: z.number().int().positive().optional(), carried_from_round: z.number().int().positive().optional(),
    disposition: z.enum(["accepted", "rebutted", "conditional", "unresolved", "needs-owner", "unaddressed"]),
    qualification: z.string(),
    evidence: text,
    evidence_ids: z.array(z.string()).default([]), gap_answer_ids: z.array(z.string()).optional(), reviewed_evidence_ids: z.array(z.string()).optional()
  }))
});
const reportSchema = z.strictObject({
  version: z.string().regex(/^r[1-9][0-9]{0,5}$/),
  title: text, language: z.enum(["ko", "en"]).optional(),
  brief_scope: z.record(z.string(), z.string()).optional(), deliberation: z.json().optional(),
  roles: rolesSchema.optional(),
  same_model: z.boolean().optional(),
  initial_positions: z.array(z.strictObject({ participant: z.enum(PARTICIPANTS), option_id: z.string(),
    new_option: z.string().nullable(), reason: text, reservations: z.string() })).optional(),
  narrative: text,
  implementation_plans: z.array(implementationPlanSchema).optional(),
  options: z.array(z.strictObject({ id: z.string(), label: text })).default([]),
  positions: z.array(z.strictObject({ participant: z.enum(PARTICIPANTS), option_id: z.string().nullable(), reason: text,
    conditions: z.array(z.strictObject({ id: z.string(), text: z.string() })) })).default([]),
  provisional: z.strictObject({ option_id: z.string(), conditions: z.array(z.string()) }).nullable().default(null),
  claims: z.array(claimSchema).min(1)
}).superRefine((report, context) => {
  const ids = new Set();
  report.claims.forEach((claim, index) => {
    if (ids.has(claim.id)) {
      context.addIssue({ code: "custom", path: ["claims", index, "id"], message: "Duplicate claim id" });
    }
    ids.add(claim.id);
    if (new Set(claim.responses.map((response) => response.participant)).size !== claim.responses.length) {
      context.addIssue({ code: "custom", path: ["claims", index, "responses"], message: "Duplicate participant response" });
    }
  });
});

function renderText(value) {
  // Escape model and user text as data, including the punctuation that starts
  // template markers, inline HTML, links, GFM autolinks and table cells.
  return value.replace(/[^\p{L}\p{M}\p{N} ]/gu, (char) =>
    char.codePointAt(0) < 128 ? "&#" + char.codePointAt(0) + ";" : char
  );
}

function lock(value) {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) lock(child);
    Object.freeze(value);
  }
  return value;
}

export function freezeReport(input) {
  const report = reportSchema.parse(input);
  const body = {
    ...report,
    outcome: "pending",
    confirmations: PARTICIPANTS.map((participant) => ({ participant, stance: "pending", fidelity: "pending" }))
  };
  const digest = createHash("sha256").update(JSON.stringify(body), "utf8").digest("hex");
  return lock({ body, digest });
}

export function renderReportMarkdown({ body }, result) {
  const copy = reportCopy(reportLanguage(body, result?.brief));
  const { t, status } = copy;
  const header = (...labels) => "| " + labels.map(t).join(" | ") + " |";
  const name = (side) => body.roles ? (side === "openai" ? t("검토자 1") : t("검토자 2")) + " · " + body.roles[reviewerRole[side]].model : LABELS[side];
  const option = (id) => body.options.find((row) => row.id === id)?.label ?? id;
  const stance = (entry) => entry ? entry.new_option ?? option(entry.option_id) ?? t("보류") : status("pending");
  const agreement = result?.agreement;
  const research = Object.entries(result?.research ?? {}).flatMap(([side, stats]) => {
    const reason = researchEndLabel(stats, copy);
    if (!reason) return [];
    const searches = Number.isSafeInteger(stats.searches) ? " · " + copy.searches(stats.searches) : "";
    return ["- " + renderText(name(side) + " · " + reason + searches), ...(stats.decision_checks ?? [])
      .filter((check) => !check.answer).map(({ question }) => "  - " + t("미해결 질문") + " · " + renderText(question))];
  });
  const claims = body.claims.map((row) =>
    "| " + [row.id, name(row.raised_by), status(row.type), row.claim, row.evidence, row.evidence_ids.join(", "), resolutionLabel(row.resolution, copy)].map(renderText).join(" | ") + " |"
  );
  const responses = body.claims.flatMap(({ id, responses }) => responses.map((response) =>
    "| " + [id, name(response.participant), status(response.disposition), responseNote(response, copy), response.disposition === "unaddressed" ? t(response.evidence) : response.evidence]
      .map(renderText).join(" | ") + " |"
  ));
  return [
    "# " + renderText(body.title), "", t("보고서") + " " + renderText(body.version),
    t("이 보고서는 자문이며 결정은 오너가 합니다."),
    ...Object.entries(body.brief_scope ?? {}).map(([k,v]) => "- " + t(scopeLabels[k]) + " · " + renderText(v)),
    "", "## " + t("결론"), "",
    ...conclusionRows({ body, outcome: result?.outcome, agreement, confirmations: result?.confirmations }, name, option, copy)
      .flatMap(({ text, items = [] }) => ["- " + renderText(text), ...items.map((v) => "  - " + renderText(v))]),
    ...(body.roles ? ["", t("보고서 작성자") + " · " + renderText(body.roles.narrator.model)] : []),
    ...(body.same_model ? ["", t("두 검토자가 같은 모델을 사용했습니다.")] : []),
    ...(result?.execution_mode === "demo" ? ["", t("모의 실행 · 앱 내 예시 응답으로 생성한 보고서입니다.")] : []),
    ...deliberationSections(body, name, result?.confirmations, copy).flatMap(({ title, lines, level }) => ["", "#".repeat(level) + " " + title, "", ...lines.map((v) => "- " + renderText(v))]),
    "", "## " + t("선택지 요약"), "",
    body.narrative.split(/\r\n|\r|\n/).map(renderText).join("\n"), "",
    ...(body.implementation_plans?.length ? ["## " + t("단계별 실행 계획 제안"), "",
      ...body.implementation_plans.flatMap((plan) => ["### " + renderText(option(plan.option_id)), "",
        header("단계", "산출물", "담당 역할", "통과 기준", "자료 ID"), "| --- | --- | --- | --- | --- |",
        ...plan.steps.map((step) => "| " + [step.phase, step.deliverable, step.role ?? t("미정"), step.pass_criteria,
          step.evidence_ids.join(", ")].map(renderText).join(" | ") + " |"), ""])] : []),
    ...(research.length ? ["## " + t("독립 웹 조사 종료 사유"), "", ...research, ""] : []),
    ...(body.initial_positions?.length ? ["## " + t("첫 입장과 변화"), "", ...body.initial_positions.flatMap((initial) => {
      const side = initial.participant;
      const review = body.positions.find((position) => position.participant === side);
      return ["### " + renderText(name(side)), "",
        "- " + renderText([stance(initial), ...(body.deliberation?.rounds.map((r) => stance(r.positions.find((p) => p.side === side))) ?? [stance(review)]), stance(result?.confirmations?.[side])].join(" → ")),
        "- " + t("첫 판단 근거") + " · " + renderText(initial.reason),
        ...(initial.reservations ? ["- " + t("첫 초안의 유보 사항") + " · " + renderText(initial.reservations)] : []), ""];
    })] : []),
    ...(body.positions.length ? ["## " + t("교차 검토 시점의 입장"), "", ...body.positions.flatMap((position) => [
      "### " + renderText(name(position.participant)) + " · " + renderText(position.option_id ?? t("보류")), "", renderText(position.reason), "",
      ...position.conditions.map(({ id, text }) => "- " + renderText(id) + " · " + renderText(text)), ""
    ])] : []),
    "## " + t("주장과 근거"), "",
    header("id", "발의", "분류", "주장", "근거", "자료 ID", "근거 공백 해소"),
    "| --- | --- | --- | --- | --- | --- | --- |", ...claims, "",
    "## " + t("주장별 판단"), "",
    header("id", "검토자", "판단", "조건", "근거"),
    "| --- | --- | --- | --- | --- |", ...responses, "",
    "## " + t("최종 확인"), "",
    header("검토자", "최종 입장", "입장 재현", "설명·계획 공정성"), "| --- | --- | --- | --- |",
    ...body.confirmations.map((c) => {
      const answer = result?.confirmations?.[c.participant];
      return "| " + [name(c.participant), answer ? answer.option_id ?? (answer.new_option ? t("새 선택지 제안") : t("보류")) : status(c.stance),
        status(answer?.fidelity ?? c.fidelity), status(answer?.narrative_fair ?? "pending")].map(renderText).join(" | ") + " |";
    }), "",
    ...PARTICIPANTS.flatMap((side) => {
      const answer = result?.confirmations?.[side];
      if (!answer) return [];
      return ["### " + renderText(name(side)), "", ...[
        ...(agreement ? [] : answer.conditions.map((value) => (result.conditions_unreviewed?.[side]?.includes(value) ? t("미검토 조건") + " · " : t("조건") + " · ") + value)),
        ...(answer.new_option ? [t("미검토 선택지") + " · " + answer.new_option] : []),
        ...(answer.narrative_feedback ? [t("설명·계획 수정 요청") + " · " + answer.narrative_feedback.passage + " · " + answer.narrative_feedback.reason] : []),
        ...answer.condition_responses.map((row) => t("교차 검토 조건") + " " + row.condition_id + " · " + status(row.response)),
        ...answer.new_unverified_claims.map((row) => t("미검증") + " · " + row.text), answer.rebuttal
      ].filter(Boolean).map((line) => "- " + renderText(line)), ""];
    }),
    ...(result?.evidence?.length ? ["## " + t("자료"), "", ...result.evidence.map((row) =>
      "- " + [row.id, status(row.grade), row.title ?? row.path ?? row.url ?? t("제출 자료"),
        ...(row.partial || row.truncated ? [t("일부 발췌")] : []), ...(row.after_last_round ? [t("마지막 라운드 뒤 확보 · 양쪽 검토 전")] : []), ...(row.matched_phrases ?? []),
        ...(row.section_heading ? [copy.section(row.section_heading)] : []),
        ...(row.focused ? [t("안건 관련 구간"), ...(row.truncated ? [t("길이 제한으로 잘림")] : [])] : []),
        ...(row.start_line ? [copy.lines(row.start_line, row.end_line)] : [])]
        .map(renderText).join(" · ")), ""] : [])
  ].join("\n") + "\n";
}
