import { reportCopy } from "./report-language.mjs";

export const optionAgreementLabels = {
  pending: "확인 대기", agreed: "합의", different: "선택이 다름", withheld: "선택 보류"
};

export const conditionAgreementLabels = {
  pending: "확인 대기", agreed: "모두 수락", disputed: "이견 있음", none: "별도 조건 없음"
};

export const conditionLabels = { pending: "확인 대기", accepted: "수락", rejected: "거절" };

// The bottom line, shown first: the computed outcome, the option and condition agreement, and each
// reviewer's own confirmed position. Nothing here is written for the summary; every line comes from
// the confirmed report or the app's agreement computation.
export function conclusionRows({ body, outcome, agreement, confirmations }, name, option, copy) {
  const { t, status } = copy;
  const rows = [{ text: t("판정") + " · " + status(outcome ?? body.outcome) }];
  if (agreement) {
    rows.push({ text: [t("선택지"), t(optionAgreementLabels[agreement.option.status]), agreement.option.option_id && option(agreement.option.option_id)].filter(Boolean).join(" · ") });
    rows.push({ text: t("조건") + " · " + t(conditionAgreementLabels[agreement.conditions.status]),
      items: agreement.conditions.entries.map((row) => [row.id, name(row.participant), t(conditionLabels[row.status]), row.text].join(" · ")) });
  }
  if (confirmations) {
    for (const side of ["openai", "claude"]) {
      const answer = confirmations[side];
      if (!answer) continue;
      const stance = answer.new_option ? t("미검토 선택지") + " · " + answer.new_option : answer.option_id ? option(answer.option_id) : t("보류");
      // With an agreement, every condition is already listed above with its status.
      rows.push({ text: [name(side), stance, answer.reason].join(" · "), items: agreement ? [] : answer.conditions ?? [] });
    }
  } else if (body.provisional) {
    rows.push({ text: t("교차 검토 시점의 잠정 권고") + " · " + option(body.provisional.option_id), items: body.provisional.conditions ?? [] });
  }
  if (outcome === "owner no response") rows.push({ text: t("오너 응답 없이 종료") });
  return rows;
}

const researchReasons = {
  decision_questions_answered: "근거 충분 · 결정에 필요한 질문에 모두 답함",
  assessment_unavailable: "근거 충분 여부를 판단하지 못함",
  no_targeted_search: "미해결 질문 있음 · 새로 검색할 질문을 정하지 못함",
  api_budget_exhausted: "설정한 API 예산에 도달함",
  provider_credits_exhausted: "Anthropic API 크레딧 부족",
  provider_rejected: "검색 요청을 공급자가 거부함",
  provider_search_failed: "공급자의 검색 도구 실행이 실패함",
  domain_scope_empty: "설정한 범위에 검색할 도메인 없음",
  search_usage_unavailable: "검색 사용량을 확인하지 못함",
  research_time_limit: "조사 시간 한도에 도달함",
  research_limit: "검색 요청 횟수 한도에 도달함"
};

const researchDetails = {
  no_decision_questions: "결정에 영향을 줄 추가 질문이 없음",
  invalid_assessment: "판단 응답의 형식이 올바르지 않음",
  incomplete: "판단 응답이 끝나기 전에 중단됨",
  output_limit: "모델이 출력 한도에 도달함",
  paused: "공급자가 검색을 일시정지함",
  unavailable: "검색 도구를 사용할 수 없음",
  too_many_requests: "검색 요청이 공급자 한도에 도달함",
  max_uses_exceeded: "공급자의 검색 횟수 한도를 초과함",
  invalid_input: "검색 입력이 올바르지 않음",
  query_too_long: "검색어가 너무 김",
  request_too_large: "검색 요청이 너무 큼",
  timeout: "판단 응답 시간을 초과함",
  rate_limited: "공급자의 요청 제한에 도달함",
  overloaded: "공급자 서버가 요청을 처리하지 못함",
  provider_error: "공급자 응답 오류",
  authentication_error: "API 키 인증 오류",
  access_denied: "API 사용 권한 오류",
  model_mismatch: "요청한 모델과 응답한 모델이 다름",
  invalid_request: "공급자가 요청 형식을 거부함",
  refused: "모델이 요청 처리를 거부함",
  repeated_query: "제안한 검색어는 이미 사용함",
  no_query: "새 검색어가 제시되지 않음"
};

export function researchEndLabel(stats, copy = reportCopy("ko")) {
  const reason = researchReasons[stats.stop_reason];
  const detail = researchDetails[stats.stop_detail];
  if (stats.stop_detail === "no_decision_questions") return copy.t(detail);
  return [reason, detail].filter(Boolean).map(copy.t).join(" · ");
}

export const scopeLabels = { scope: "검토 범위", settled_decisions: "이미 정한 사항", constraints: "제약", evidence_scope: "근거 범위" };
const roundStops = { settled: "주장이 모두 정리됨", stalemate: "새로 확인할 사항이 없음", max_rounds: "선택한 라운드 수에 도달",
  owner_stopped: "오너가 보고서 작성을 선택함", budget: "추가 라운드 예산 부족" };

export function qualificationLabel(code, copy) {
  return code === "partial_excerpt" ? copy.t("일부 발췌") : code;
}

// The qualification plus, for a response kept from an earlier round, the round it was given in.
export function responseNote(response, copy) {
  return [qualificationLabel(response.qualification, copy), response.carried_from_round ? copy.carried(response.carried_from_round) : ""]
    .filter(Boolean).join(" · ");
}

export function resolutionLabel(resolution, copy) {
  if (!resolution) return "";
  const link = resolution.claim_id + " ← " + resolution.evidence_ids.join(", ");
  const round = copy.round(resolution.round);
  return copy.language === "en" ? "Gap resolved · " + link + " (confirmed by both reviewers, " + round + ")" :
    "근거로 해소됨 · " + link + " (양쪽 확인, " + round + ")";
}

export function deliberationSections(body, name, confirmations, copy) {
  const d = body.deliberation;
  if (!d) return [];
  const { t, status } = copy;
  const sections = [];
  const section = (title, lines, level = 2) => sections.push({ title: t(title), lines, level });
  const progress = [copy.round(d.rounds.length) + " · " + t(roundStops[d.stop_reason])];
  section("라운드 진행", progress);
  for (const round of d.rounds) {
    for (const gap of round.resolved_gaps ?? []) progress.push(resolutionLabel(gap, copy));
    for (const row of round.requests) progress.push([copy.roundRequest(round.round), name(row.side), row.issue_id,
      row.section_heading ?? row.question, status(row.status), status(row.reason), row.evidence_id,
      row.after_last_round && ["available", "owner_statement"].includes(row.status) ? t("마지막 라운드 뒤 확보 · 양쪽 검토 전") : null].filter(Boolean).join(" · "));
    for (const p of round.positions) progress.push([copy.round(round.round), name(p.side), p.option_id ?? t("보류"), ...p.conditions, p.position_change].filter(Boolean).join(" · "));
  }
  if (d.unresolved.length) {
    const issues = [];
    const awaiting = [];
    const types = new Map(body.claims.map((c) => [c.id, c.type]));
    for (const c of d.unresolved) {
      const claim = c.id + " · " + c.claim;
      if (c.responses.every((r) => r.disposition === "unaddressed") && !c.disagreements.length &&
          !c.next_checks.length && !c.requests.length && types.get(c.id) !== "missing-evidence") {
        awaiting.push(claim + " · " + t("다음 확인 미지정"));
        continue;
      }
      issues.push(claim,
        ...c.responses.map((r) => [name(r.participant), status(r.disposition), responseNote(r, copy), r.disposition === "unaddressed" ? t(r.evidence) : r.evidence].filter(Boolean).join(" · ")),
        ...c.disagreements.map((r) => name(r.side) + " · " + r.why),
        ...c.next_checks.map((r) => [name(r.side), status(r.kind), r.ask ?? r.question ?? r.section_heading, r.target_claim_id ?? r.source_id, ...(r.required_phrases ?? [])].filter(Boolean).join(" · ")),
        ...(!c.next_checks.length ? [t(c.responses.some((r) => r.disposition === "unaddressed") ? "다음 확인 미지정 · 검토자 응답 대기" : "다음 확인 미지정")] : []),
        ...c.requests.map((r) => [name(r.side), status(r.status), status(r.reason), r.evidence_id].filter(Boolean).join(" · "))
      );
    }
    section("합의하지 못한 점", issues);
    if (awaiting.length) section("양쪽 모두 아직 답하지 않음", awaiting, 3);
  }
  const premises = [];
  const facts = [];
  const actions = [];
  for (const review of d.rounds.at(-1)?.positions ?? []) {
    const position = confirmations?.[review.side] ?? review;
    const choice = body.options.find((option) => option.id === position.option_id)?.label ?? position.new_option ?? t("보류");
    if (position.open_premises?.length === 0) premises.push(name(review.side) + " · " + t("열린 전제 없음"));
    if (position.established_facts?.length === 0) facts.push(name(review.side) + " · " + t("별도로 확인한 사실 없음"));
    if (position.implementation_actions?.length === 0) actions.push(name(review.side) + " · " + t("제안한 후속 행동 없음"));
    for (const premise of position.open_premises ?? []) {
      const fallback = body.options.find((option) => option.id === premise.otherwise_option_id)?.label ?? t("권고 보류");
      premises.push([name(review.side), premise.text, t("이 전제가 틀리면") + " → " + fallback].join(" · "));
    }
    for (const fact of position.established_facts ?? []) facts.push([name(review.side), fact.text, fact.evidence_ids.join(", ")].join(" · "));
    for (const action of position.implementation_actions ?? []) actions.push([name(review.side), choice, action].join(" · "));
  }
  if (premises.length) section("결정을 바꾸는 전제", premises);
  if (facts.length) section("권고의 근거로 확인한 사실", facts);
  if (actions.length) section("실행 계획 · 검토자가 제안한 후속 행동", actions);
  return sections;
}
