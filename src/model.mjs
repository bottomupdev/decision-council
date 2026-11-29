import { z } from "zod";

export const PARTICIPANTS = Object.freeze(["openai", "claude"]);
export const STAGES = Object.freeze(["research", "initial", "cross_review", "narrating", "confirming", "checking_conditions"]);
export const MODEL_OUTCOMES = Object.freeze([
  "completed", "refused", "incomplete", "timeout", "cancelled",
  "rate_limited", "provider_error", "model_mismatch", "paused", "authentication_error", "access_denied", "invalid_request", "overloaded",
  "provider_credits_exhausted", "output_limit", "search_tool_error"
]);

export function adaptiveClaude(model) {
  return /^claude-(?:opus-5-5|fable-5-2)(?:-\d{8}|-\d{4}-\d{2}-\d{2})?$/.test(model);
}

export function modelOutputCaps(provider, model) {
  return provider === "claude" && adaptiveClaude(model) ? [8000, 5000, 3200] : [5000, 3000, 1800];
}

const modelId = z.string().min(1).max(200);
const modelChoice = z.strictObject({ provider: z.enum(PARTICIPANTS), model: modelId });
export const rolesSchema = z.strictObject({
  formatter: modelChoice,
  narrator: modelChoice,
  reviewer1: modelChoice,
  reviewer2: modelChoice
});
// The original participant keys remain stable in reports and evidence IDs.
export const reviewerRole = Object.freeze({ openai: "reviewer1", claude: "reviewer2" });
export function sameReviewerModel(roles) {
  return Boolean(roles && roles.reviewer1.provider === roles.reviewer2.provider && roles.reviewer1.model === roles.reviewer2.model);
}
const tokenCount = z.number().int().nonnegative();
export const usageSchema = z.strictObject({
  input_tokens: tokenCount,
  output_tokens: tokenCount,
  web_search_requests: tokenCount.nullable()
});
const requestSchema = z.strictObject({
  model: modelId,
  stage: z.enum([...STAGES, "structuring"]),
  instructions: z.string().min(1),
  input: z.string().min(1),
  max_output_tokens: z.number().int().positive(),
  schema: z.record(z.string(), z.unknown()).nullable().default(null),
  tools: z.array(z.strictObject({ name: z.string().min(1), config: z.record(z.string(), z.unknown()) })).default([])
}).superRefine((request, context) => {
  if (request.stage !== "research" && request.tools.length) {
    context.addIssue({ code: "custom", path: ["tools"], message: "Only research requests may include tools" });
  }
});

const resultSchema = z.strictObject({
  outcome: z.enum(MODEL_OUTCOMES),
  served_model: modelId.nullable(),
  text: z.string().nullable(),
  usage: usageSchema.nullable(),
  sources: z.array(z.strictObject({
    url: z.string(), title: z.string(), excerpt: z.string().nullable(), cited: z.boolean()
  })).default([]),
  queries: z.array(z.string()).optional(),
  search_error: z.enum(["unavailable", "too_many_requests", "max_uses_exceeded", "invalid_input", "query_too_long", "request_too_large", "unknown"]).optional()
}).superRefine((result, context) => {
  if (result.outcome === "completed" && (!result.served_model || !result.text?.trim())) {
    context.addIssue({ code: "custom", message: "A completed request needs a served model and response text" });
  }
});

// The application owns participant assignment, phase rules and retries. One adapter
// execution represents one request. Transport modules supply execute separately.
export function createModelAdapter({ participant, execute }) {
  z.enum(PARTICIPANTS).parse(participant);
  if (typeof execute !== "function") throw new TypeError("An adapter needs an execute function.");
  return Object.freeze({
    participant,
    async run(input, { signal, onSources } = {}) {
      const request = requestSchema.parse(input);
      signal?.throwIfAborted();
      const result = resultSchema.parse(await execute(request, { signal, onSources }));
      return { participant, requested_model: request.model, ...result };
    }
  });
}
