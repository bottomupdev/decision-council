import { dollars, micros } from "./budget.mjs";
import { PARTICIPANTS, modelOutputCaps, reviewerRole } from "./model.mjs";
import { basePhases, schema } from "./review-contracts.mjs";

const fitsBudget = (amount, balance) => balance.remaining_usd === null || dollars(amount) <= balance.remaining_usd;
const defaultModel = (models, provider) => ({ provider, model: models[provider] });
const phaseModel = (brief, models, stage, side) =>
  brief.roles?.[stage === "narrating" ? "narrator" : reviewerRole[side]] ?? defaultModel(models, side);

function planBase(brief, evidence, models, pricing, balances) {
  const commonBytes = Buffer.byteLength(JSON.stringify([brief, evidence])) + 1024;
  const slots = { openai: {}, claude: {} }, amounts = {}, outputTokens = { openai: {}, claude: {} };
  const tasks = basePhases.flatMap((stage) => (stage === "narrating" ? [brief.narrator] : PARTICIPANTS)
    .map((side) => ({ stage, side, assignment: phaseModel(brief, models, stage, side) })));
  const upstream = Object.fromEntries(basePhases.map((stage) => [stage, tasks.filter((task) => task.stage === stage)
    .reduce((total, { assignment }) => total + modelOutputCaps(assignment.provider, assignment.model)[0], 0)]));
  // Later messages carry both reviews and repeat some claims in their structured form.
  const allowance = { initial: 0, cross_review: 2 * upstream.initial + 4000,
    narrating: 2 * (upstream.initial + upstream.cross_review) + 8000,
    confirming: 2 * upstream.initial + 3 * upstream.cross_review + upstream.narrating + 12_000 };
  for (const provider of PARTICIPANTS) {
    const assigned = tasks.filter(({ assignment }) => assignment.provider === provider);
    for (const tier of [0, 1, 2]) {
      let amount = 0;
      for (const { stage, side, assignment } of assigned) {
        const cap = modelOutputCaps(provider, assignment.model)[tier];
        const inputBytes = commonBytes + allowance[stage] + Buffer.byteLength(JSON.stringify(schema[stage]));
        const { estimate, price } = pricing(assignment);
        if (!estimate || !price) throw new Error("api_pricing_required");
        slots[side][stage] = micros(estimate({ inputBytes, outputTokens: cap, searches: 0 }));
        outputTokens[side][stage] = cap;
        amount += slots[side][stage] * (["narrating", "confirming"].includes(stage) ? 2 : 1);
      }
      amounts[provider] = amount;
      if (fitsBudget(amount, balances[provider])) break;
    }
  }
  return { slots, amounts, outputTokens };
}

// Estimate the selected review path with two possible report revisions. Optional
// research, retries and owner-triggered condition checks are quoted separately.
function plannedReviewCost(brief, plan, models, pricing, evidence) {
  const totals = { ...plan.amounts };
  const pairCaps = PARTICIPANTS.reduce((n, side) => n + plan.outputTokens[side].cross_review, 0);
  const sharedBytes = Buffer.byteLength(JSON.stringify([brief, evidence]));
  for (const side of PARTICIPANTS) {
    const assignment = phaseModel(brief, models, "cross_review", side);
    const quote = pricing(assignment).estimate;
    const cap = plan.outputTokens[side].cross_review;
    for (let round = 2; round <= brief.maxRounds; round++) {
      totals[assignment.provider] += micros(quote({ inputBytes: sharedBytes + pairCaps * (round + 2) * 2 + 8192,
        outputTokens: cap, searches: 0 }));
    }
    const confirming = phaseModel(brief, models, "confirming", side);
    totals[confirming.provider] += plan.slots[side].confirming;
  }
  const writer = phaseModel(brief, models, "narrating", brief.narrator);
  totals[writer.provider] += plan.slots[brief.narrator].narrating;
  return Object.fromEntries(Object.entries(totals).map(([provider,n]) => [provider, dollars(n)]));
}

export { plannedReviewCost, defaultModel, fitsBudget, phaseModel, planBase };
