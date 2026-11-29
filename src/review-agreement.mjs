import { createHash } from "node:crypto";
import { PARTICIPANTS } from "./model.mjs";

const NS = { openai: "O", claude: "C" };
const opponentOf = (side) => PARTICIPANTS.find((participant) => participant !== side);
const conditionText = (text) => text.trim().normalize("NFC");

function toConditions(run) {
  return PARTICIPANTS.flatMap((side) => run.outputs.cross_review[side].position.conditions.map((text, index) => ({
    id: NS[side] + "K" + (index + 1), participant: side, text
  })));
}

function supporters(positions, conditions = []) {
  const [a, b] = PARTICIPANTS.map((side) => positions[side]);
  const rejected = PARTICIPANTS.some((side) => positions[side].condition_responses?.some((row) => {
    const condition = conditions.find((item) => item.id === row.condition_id);
    return row.response === "reject" && condition && positions[condition.participant].conditions.some((value) =>
      conditionText(value) === conditionText(condition.text));
  }));
  if (!a.option_id || !b.option_id || a.option_id !== b.option_id || rejected) return "disagreement documented";
  if (a.conditions.length || b.conditions.length) return "conditional agreement";
  return "agreement";
}

function confirmedAgreement(run) {
  const confirmations = run.outputs.confirming;
  const [a, b] = PARTICIPANTS.map((side) => confirmations[side].option_id);
  const sameOption = a && a === b;
  const original = toConditions(run);
  const entries = PARTICIPANTS.flatMap((participant) => {
    const opponent = opponentOf(participant);
    const replies = confirmations[opponent].condition_responses;
    const followup = run.outputs.checking_conditions?.[opponent]?.condition_responses;
    const seen = new Set();
    return confirmations[participant].conditions.flatMap((text, index) => {
      const value = conditionText(text);
      if (!value || seen.has(value)) return [];
      seen.add(value);
      const prior = original.filter((row) => row.participant === participant && conditionText(row.text) === value);
      const id = prior[0]?.id ?? NS[participant] + "F" + (index + 1);
      const previous = replies.filter((row) => prior.some((condition) => condition.id === row.condition_id)).map((row) => row.response);
      const response = followup?.find((row) => row.condition_id === id)?.response ?? (previous.includes("reject") ? "reject" : previous.find((row) => row === "accept"));
      return [{ id, participant, text, changed: !prior.length, status: { accept: "accepted", reject: "rejected" }[response] ?? "pending" }];
    });
  });
  return {
    option: { status: sameOption ? "agreed" : a && b ? "different" : "withheld", option_id: sameOption ? a : null },
    conditions: { status: entries.some((row) => row.status === "rejected") ? "disputed" :
      entries.some((row) => row.status === "pending") ? "pending" : entries.length ? "agreed" : "none", entries }
  };
}

function agreementOutcome(agreement) {
  if (agreement.option.status !== "agreed" || agreement.conditions.status === "disputed") return "disagreement documented";
  if (agreement.conditions.status === "pending") return "conditions pending";
  return agreement.conditions.status === "agreed" ? "conditional agreement" : "agreement";
}

const pendingAgreement = { option: { status: "pending", option_id: null }, conditions: { status: "pending", entries: [] } };
const pendingConditionTargets = (agreement) => Object.fromEntries(PARTICIPANTS.map((side) => [side,
  agreement.conditions.entries.filter((row) => row.participant !== side && row.status === "pending")]));

function positionSignature(position) {
  return JSON.stringify([position.option_id, position.new_option?.trim().normalize("NFC") ?? null,
    [...new Set(position.conditions.map(conditionText))].sort()]);
}

function afterConfirmation(run) {
  const confirmations = run.outputs.confirming;
  if (PARTICIPANTS.some((side) => confirmations[side].fidelity === "inaccurate" || confirmations[side].narrative_fair === "no")) return "fidelity_unresolved";
  const rank = ["disagreement documented", "conditional agreement", "agreement"];
  const conditions = toConditions(run);
  const outcome = supporters(confirmations, conditions);
  for (const side of PARTICIPANTS) {
    const earlier = run.outputs.cross_review[side].position;
    const current = confirmations[side];
    if (positionSignature(current) !== positionSignature(earlier) &&
        current.new_unverified_claims.some((item) => item.would_change_decision_if_true) &&
        rank.indexOf(outcome) > rank.indexOf(supporters({ ...confirmations, [side]: earlier }, conditions))) return "unverified_position_change";
  }
  return outcome;
}

function confirmationDigest(confirmations) {
  if (!PARTICIPANTS.every((side) => confirmations?.[side])) return null;
  const replies = PARTICIPANTS.map((side) => {
    const { report_version, report_digest, ...response } = confirmations[side];
    return [side, response];
  });
  return createHash("sha256").update(JSON.stringify(replies)).digest("hex");
}

export { NS, afterConfirmation, agreementOutcome, confirmationDigest, confirmedAgreement, pendingAgreement, pendingConditionTargets, toConditions };
