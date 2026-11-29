import { PARTICIPANTS } from "./model.mjs";

function gapVotes(claim) {
  if (claim.type !== "missing-evidence") return null;
  const rows = PARTICIPANTS.map((side) => claim.responses?.find((row) => row.participant === side));
  const disposition = rows[0]?.disposition;
  if (!["accepted", "rebutted"].includes(disposition) || rows[1]?.disposition !== disposition) return null;
  const votes = rows.map((row) => disposition === "accepted" ? row.gap_answer_ids : row.reviewed_evidence_ids ?? row.evidence_ids);
  return votes.every((ids) => ids?.length) ? votes : null;
}

export function gapResolution(claim) {
  const votes = gapVotes(claim);
  if (!votes) return null;
  const evidence_ids = [...new Set(votes[0].filter((id) => votes[1].includes(id)))];
  return evidence_ids.length ? { claim_id: claim.id, evidence_ids, round: Math.max(...claim.responses.map((r) => r.round)) } : null;
}

export function addGapChecks(claims, reviews, language = "ko") {
  for (const claim of claims) {
    const votes = gapVotes(claim);
    if (!votes || gapResolution(claim)) continue;
    PARTICIPANTS.forEach((side, index) => {
      const ids = [...new Set(votes[1 - index])].sort();
      reviews[side].next_checks.push({ kind: "argument", claim_id: claim.id, target_claim_id: claim.id,
        evidence_ids: ids, origin: "app", ask: language === "en" ? "Check whether the other reviewer’s evidence (" + ids.join(", ") + ") answers this evidence gap." :
          "상대가 인용한 " + ids.join(", ") + " 자료가 이 근거 공백에 답하는지 확인하세요." });
    });
  }
}

export function openClaim(claim) {
  const responses = claim.responses ?? [];
  if (claim.type === "missing-evidence") return !gapResolution(claim);
  return !PARTICIPANTS.every((side) => responses.some((r) => r.participant === side)) ||
    responses.some(({ disposition }) => !["accepted", "rebutted"].includes(disposition)) ||
    new Set(responses.map(({ disposition }) => disposition)).size > 1;
}

const stance = (position) => JSON.stringify([position.option_id, [...new Set(position.conditions ?? [])].sort()]);
const argumentKey = (side, check) => JSON.stringify([side, check.claim_id, check.target_claim_id, check.evidence_ids ?? []]);

export function roundDecision({ round, maxRounds, claims, reviews, previous, drafts, requests, usedArguments = [] }) {
  const open = claims.filter(openClaim);
  if (!open.length) return "settled";
  if (round >= maxRounds) return "max_rounds";
  for (const claim of open) {
    if (requests.some((row) => row.issue_id === claim.id && ["available", "owner_statement"].includes(row.status))) return "continue";
    for (const side of PARTICIPANTS) {
      const current = reviews[side];
      const prior = previous?.reviews[side];
      const response = claim.responses.find((row) => row.participant === side);
      const before = previous?.claims.find((row) => row.id === claim.id)?.responses.find((row) => row.participant === side);
      if (before && response && before.disposition !== response.disposition && response.disposition !== "unaddressed") return "continue";
      if (stance(current.position) !== stance(prior?.position ?? drafts[side]) && (claim.raised_by === side ||
          current.remaining_disagreements.some((row) => row.claim_id === claim.id))) return "continue";
      if (current.next_checks.some((check) => check.kind === "argument" && check.claim_id === claim.id &&
          (check.origin === "app" || claims.some((target) => target.id === check.target_claim_id && target.raised_by !== side && openClaim(target))) &&
          !usedArguments.includes(argumentKey(side, check)))) return "continue";
    }
  }
  return "stalemate";
}

export function argumentKeys(reviews) {
  return PARTICIPANTS.flatMap((side) => reviews[side].next_checks.filter((check) => check.kind === "argument").map((check) => argumentKey(side, check)));
}

export function roundReport(run) {
  const round = run.pastRounds.at(-1);
  const unresolved = round.claims.flatMap((claim) => {
    const disagreements = PARTICIPANTS.flatMap((side) => round.reviews[side].remaining_disagreements
      .filter((row) => row.claim_id === claim.id).map((row) => ({ side, ...row })));
    const next_checks = PARTICIPANTS.flatMap((side) => round.reviews[side].next_checks
      .filter((row) => row.claim_id === claim.id).map((row) => ({ side, ...row })));
    if (!openClaim(claim) && !disagreements.length) return [];
    return [{
      id: claim.id, claim: claim.claim, responses: claim.responses, disagreements, next_checks,
      requests: run.pastRounds.flatMap((r) => r.evidence_responses.filter((row) => row.issue_id === claim.id &&
        (row.status === "not_available" || row.after_last_round)))
    }];
  });
  return { stop_reason: run.roundsStopReason, unresolved, rounds: run.pastRounds.map((r) => ({
    round: r.round, positions: PARTICIPANTS.map((side) => ({ side, ...r.reviews[side].position })),
    resolved_gaps: r.claims.map(gapResolution).filter((gap) => gap?.round === r.round), requests: r.evidence_responses
  })) };
}
