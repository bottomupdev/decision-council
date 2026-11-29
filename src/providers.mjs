import { adaptiveClaude, createModelAdapter } from "./model.mjs";

const OPENAI = "https://api.openai.com/v1/responses";
const CLAUDE = "https://api.anthropic.com/v1/messages";

function usage(input, output, searches) {
  if (!Number.isSafeInteger(input) || input < 0 || !Number.isSafeInteger(output) || output < 0) return null;
  return { input_tokens: input, output_tokens: output, web_search_requests: Number.isSafeInteger(searches) && searches >= 0 ? searches : null };
}

function failed(outcome) {
  return { outcome, served_model: null, text: null, usage: null };
}

const httpOutcome = { 400: "invalid_request", 401: "authentication_error", 403: "access_denied", 429: "rate_limited", 529: "overloaded" };

async function readJson(response) {
  const decoder = new TextDecoder();
  let value = "";
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 4 * 1024 * 1024) throw new Error("oversize_response");
    value += decoder.decode(chunk, { stream: true });
  }
  return JSON.parse(value + decoder.decode());
}

function modelResult(request, model, text, outcome, tokens, sources = []) {
  if (model && model !== request.model && !new RegExp("^" + request.model.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "-(?:\\d{8}|\\d{4}-\\d{2}-\\d{2})$").test(model)) {
    outcome = "model_mismatch";
  }
  if (outcome === "completed" && (!model || !text.trim())) outcome = "incomplete";
  return { outcome, served_model: model ?? null, text: outcome === "completed" ? text : null, usage: tokens, sources };
}

function source(url, title, excerpt = null, cited = false) {
  return { url, title: typeof title === "string" ? title.slice(0, 400) : url, excerpt, cited };
}

function openaiResult(request, data) {
  const blocks = (data.output ?? []).filter((item) => item.type === "message").flatMap((item) => item.content ?? []);
  const text = blocks.filter((item) => item.type === "output_text").map((item) => item.text).join("\n");
  const sources = blocks.flatMap((item) => item.annotations ?? []).filter((item) => item.type === "url_citation" && typeof item.url === "string")
    .map((item) => source(item.url, item.title, null, true));
  for (const item of data.output ?? []) {
    for (const found of item.action?.sources ?? []) {
      if (typeof found.url === "string") sources.push(source(found.url, found.title));
    }
  }
  const failedSearch = (data.output ?? []).some((item) => item.type === "web_search_call" && item.status === "failed");
  const outcome = blocks.some((item) => item.type === "refusal") ? "refused" : failedSearch ? "search_tool_error" :
    data.incomplete_details?.reason === "max_output_tokens" ? "output_limit" : data.status === "completed" ? "completed" : "incomplete";
  const searchActions = (data.output ?? []).filter((item) => item.type === "web_search_call" && item.action?.type === "search");
  const searches = data.tool_usage?.web_search?.num_requests ?? data.usage?.web_search_requests ?? data.usage?.output_tokens_details?.web_search_requests ??
    (request.stage === "research" && data.status === "completed" ? searchActions.length : null);
  const result = modelResult(request, data.model, text, outcome, usage(data.usage?.input_tokens, data.usage?.output_tokens, searches), sources);
  if (failedSearch) result.search_error = "unknown";
  result.queries = searchActions.flatMap(({ action }) => action.queries ?? [action.query]).filter((query) => typeof query === "string").slice(0, 25);
  return result;
}

function claudeResult(request, data) {
  const blocks = data.content ?? [];
  const text = blocks.filter((item) => item.type === "text").map((item) => item.text).join("\n");
  const sources = blocks.flatMap((item) => item.citations ?? []).filter((item) => item.type === "web_search_result_location" && typeof item.url === "string")
    .map((item) => source(item.url, item.title, typeof item.cited_text === "string" ? item.cited_text : null, true));
  for (const block of blocks) {
    if (block.type !== "web_search_tool_result" || !Array.isArray(block.content)) continue;
    for (const found of block.content) if (typeof found.url === "string") sources.push(source(found.url, found.title));
  }
  const searchErrors = blocks.filter((block) => block.type === "web_search_tool_result" && block.content?.type === "web_search_tool_result_error");
  const blockingError = searchErrors.find(({ content }) => content.error_code !== "max_uses_exceeded");
  const searchError = (blockingError ?? searchErrors[0])?.content;
  const outcome = data.stop_reason === "refusal" ? "refused" : blockingError ? "search_tool_error" : data.stop_reason === "max_tokens" ? "output_limit" :
    data.stop_reason === "end_turn" ? "completed" : data.stop_reason === "pause_turn" && request.stage === "research" ? "paused" : "incomplete";
  const result = modelResult(request, data.model, text, outcome,
    usage(data.usage?.input_tokens, data.usage?.output_tokens, data.usage?.server_tool_use?.web_search_requests), sources);
  result.queries = blocks.filter((block) => block.type === "server_tool_use" && block.name === "web_search")
    .map((block) => block.input?.query).filter((query) => typeof query === "string").slice(0, 25);
  if (searchError) result.search_error = searchError.error_code === "invalid_tool_input" ? "invalid_input" :
    ["unavailable", "too_many_requests", "max_uses_exceeded", "invalid_input", "query_too_long", "request_too_large"].includes(searchError.error_code)
      ? searchError.error_code : "unknown";
  return result;
}

async function readSearchStream(response, openai, req, onSources) {
  const decoder = new TextDecoder();
  const blocks = [];
  let final;
  let message;
  let buffer = "";
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 4 * 1024 * 1024) throw new Error("oversize_stream");
    buffer += decoder.decode(chunk, { stream: true });
    for (let end; (end = buffer.indexOf("\n")) >= 0;) {
      const line = buffer.slice(0, end).trimEnd();
      buffer = buffer.slice(end + 1);
      if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
      const event = JSON.parse(line.slice(6));
      if (openai) {
        if (event.type === "response.output_item.done") {
          onSources?.(openaiResult(req, { output: [event.item] }).sources);
        }
        if (event.type === "response.output_text.annotation.added" && event.annotation?.type === "url_citation") {
          onSources?.([source(event.annotation.url, event.annotation.title, null, true)]);
        }
        if (["response.completed", "response.incomplete", "response.failed"].includes(event.type)) final = event.response;
      } else {
        if (event.type === "message_start") message = { ...event.message, content: blocks };
        if (event.type === "content_block_start") blocks[event.index] = event.content_block;
        if (event.type === "content_block_delta") {
          const block = blocks[event.index], delta = event.delta;
          if (delta.type === "text_delta") block.text = (block.text ?? "") + delta.text;
          if (delta.type === "citations_delta") (block.citations ??= []).push(delta.citation);
          if (delta.type === "input_json_delta") block.partial = (block.partial ?? "") + delta.partial_json;
        }
        if (event.type === "content_block_stop") {
          const block = blocks[event.index];
          if (block.partial !== undefined) {
            if (block.partial) block.input = JSON.parse(block.partial);
            delete block.partial;
          }
          onSources?.(claudeResult(req, { content: [block] }).sources);
        }
        if (event.type === "message_delta" && message) {
          Object.assign(message, event.delta);
          const previous = message.usage;
          message.usage = { ...previous, ...event.usage, server_tool_use: { ...previous?.server_tool_use, ...event.usage?.server_tool_use } };
        }
        if (event.type === "message_stop") final = message;
      }
    }
  }
  if (!final) return failed("incomplete");
  return (openai ? openaiResult : claudeResult)(req, final);
}

// The Responses web search context is capped separately from the model context.
// https://developers.openai.com/api/docs/guides/tools-web-search#limitations
const searchContext = 128_000;
const builtInModels = {
  openai: { "gpt-6.2-sol": [2, 10, searchContext], "gpt-6.2-astra": [8, 40, searchContext] },
  claude: { "claude-opus-5-5": [4, 20, 1_000_000], "claude-fable-5-2": [8, 40, 1_000_000] }
};

export function createApiModels(env = process.env, send = fetch, connectionKey) {
  const key = { openai: env.OPENAI_API_KEY, claude: env.ANTHROPIC_API_KEY };
  const models = { openai: env.COUNCIL_OPENAI_MODEL || "gpt-6.2-sol", claude: env.COUNCIL_CLAUDE_MODEL || "claude-opus-5-5" };
  if (!connectionKey && (!key.openai?.trim() || !key.claude?.trim())) return null;
  const adapters = Object.fromEntries(["openai", "claude"].map((participant) => [
    participant, createModelAdapter({ participant, execute: async (request, { signal, onSources }) => {
      const started = request.tools[0]?.config;
      const text = request.schema ? { format: { type: "json_schema", name: request.stage, schema: request.schema, strict: true } } : undefined;
      const openai = participant === "openai";
      const adaptive = !openai && adaptiveClaude(request.model);
      const effort = adaptive && (["initial", "cross_review"].includes(request.stage) && request.max_output_tokens >= 5000 ? "medium" : "low");
      const outputConfig = { ...(effort ? { effort } : {}),
        ...(request.schema ? { format: { type: "json_schema", schema: request.schema } } : {}) };
      const credential = connectionKey ? connectionKey(participant) : key[participant];
      if (!credential) return failed("authentication_error");
      const payload = openai ? {
        model: request.model, store: false, input: request.input, instructions: request.instructions,
        max_output_tokens: request.max_output_tokens, text,
        ...(started ? { stream: true } : {}),
        ...(started ? { tools: [{ type: "web_search", search_context_size: "low", ...(Object.keys(started.filters ?? {}).length ? { filters: started.filters } : {}) }],
          max_tool_calls: started.limit, include: ["web_search_call.action.sources"] } : {})
      } : {
        model: request.model, system: request.instructions, max_tokens: request.max_output_tokens,
        messages: [{ role: "user", content: request.input }],
        ...(Object.keys(outputConfig).length ? { output_config: outputConfig } : {}),
        ...(started ? { stream: true, tools: [{ ...(adaptive ? { type: "web_search_20260209", allowed_callers: ["direct"] }
          : { type: "web_search_20250305" }), name: "web_search", max_uses: started.limit, ...started.filters }] } : {})
      };
      try {
        const response = await send(openai ? OPENAI : CLAUDE, {
          method: "POST", redirect: "error", signal, headers: {
            "content-type": "application/json",
            ...(openai ? { authorization: "Bearer " + credential } : { "x-api-key": credential, "anthropic-version": "2023-06-01" })
          }, body: JSON.stringify(payload)
        });
        if (!response.ok) {
          if (!openai && response.status === 400) {
            const error = (await readJson(response).catch(() => null))?.error;
            if (error?.type === "invalid_request_error" && /^Your credit balance is too low\b/i.test(error.message)) {
              return failed("provider_credits_exhausted");
            }
          } else await response.body?.cancel();
          return failed(httpOutcome[response.status] ?? "provider_error");
        }
        if (started && response.headers.get("content-type")?.includes("text/event-stream")) {
          return await readSearchStream(response, openai, request, onSources);
        }
        return (openai ? openaiResult : claudeResult)(request, await readJson(response));
      } catch {
        return failed(signal?.aborted ? "timeout" : "provider_error");
      }
    } })
  ]));
  const price = {}, estimate = {}, modelCatalog = {}, pricedModels = {};
  for (const side of ["openai", "claude"]) {
    const prefix = side === "openai" ? "COUNCIL_OPENAI" : "COUNCIL_CLAUDE";
    modelCatalog[side] = [...new Set([models[side], ...Object.keys(builtInModels[side])])];
    pricedModels[side] = new Map();
    for (const model of modelCatalog[side]) {
      const standard = Object.hasOwn(builtInModels[side], model);
      const [input, output, defaultWindow] = standard ? builtInModels[side][model] : [];
      const defaults = [input, output, standard ? 0.01 : undefined];
      const isDefault = model === models[side];
      const rates = ["INPUT_PER_MTOK", "OUTPUT_PER_MTOK", "PER_SEARCH"].map((name, index) =>
        Number((isDefault && env[prefix + "_" + name]?.trim()) || defaults[index]));
      if (!rates.every((number) => Number.isFinite(number) && number >= 0 && number <= 10_000)) continue;
      const longContext = standard && side === "openai";
      const context = Number((isDefault ? env[prefix + "_INPUT_WINDOW"] : undefined) ?? defaultWindow ?? 0);
      const cost = ({ input_tokens, output_tokens, web_search_requests }) => {
        const long = longContext && input_tokens > 272_000;
        return (rates[0] * input_tokens * (long ? 2 : 1) + rates[1] * output_tokens * (long ? 1.5 : 1)) / 1_000_000 + rates[2] * (web_search_requests ?? 0);
      };
      const quote = ({ inputBytes, outputTokens, searches }) => {
        // The first model pass sees the request alone. Each subsequent pass can
        // include the full Claude context, or the request plus the OpenAI search context.
        if (searches && (!Number.isSafeInteger(context) || context <= 0 || context > 10_000_000)) return null;
        const subsequentInput = context + (side === "openai" ? inputBytes : 0);
        return cost({ input_tokens: inputBytes + (searches ? searches * subsequentInput : 0),
          output_tokens: outputTokens, web_search_requests: searches });
      };
      pricedModels[side].set(model, { price: cost, estimate: quote });
      if (isDefault) {
        price[side] = cost;
        estimate[side] = quote;
      }
    }
  }
  return { adapters, models, modelCatalog, price, estimate, modelPricing: (side, model) => pricedModels[side]?.get(model) };
}
