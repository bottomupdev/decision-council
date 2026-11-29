import { openClaim } from "./rounds.mjs";
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";
import { createHash } from "node:crypto";
import { z } from "zod";
import { cjk, containsPhrase, documentWords, extractHtmlText, extractTextSection } from "./html-text.mjs";

const MAX_BYTES = 256 * 1024;
const SECONDS = 1000;
const MAX_CANDIDATES = 80;

export function researchEvidenceExcerpt({ id, url, text }) {
  return { id, url, excerpt: text.slice(0, 1500) };
}
const withinDomain = (host, domain) => host === domain || host.endsWith("." + domain);

function publicIPv4(ip) {
  if (isIP(ip) !== 4) return false;
  const [a,b,c] = ip.split(".").map(Number);
  return a > 0 && a < 224 && ![10,127].includes(a) &&
    !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) &&
    !(a === 198 && ([18, 19].includes(b) || (b === 51 && c === 100))) &&
    !(a === 203 && b === 0 && c === 113);
}

export function sourceUrl(input, policy = {}) {
  try {
    const url = new URL(input);
    if (url.protocol !== "https:" || url.port || url.username || url.password || url.href.length > 2048) return null;
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (!host.includes(".") || host.endsWith(".local") || (isIP(host) && !publicIPv4(host))) return null;
    const inList = (domains) => domains.some((domain) => withinDomain(host, domain));
    if (policy.allowed_domains?.length && !inList(policy.allowed_domains)) return null;
    if (policy.blocked_domains?.length && inList(policy.blocked_domains)) return null;
    url.hash = "";
    return url;
  } catch { return null; }
}

function researchUrl(input, policy) {
  const url = sourceUrl(input, policy);
  if (!url) return null;
  for (const name of [...url.searchParams.keys()]) {
    if (/^utm_(?:source|medium|campaign|term|content|id)$/i.test(name)) url.searchParams.delete(name);
  }
  return url;
}

async function readResponse(url, ip, signal) {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      lookup: (_name, options, done) => options.all ? done(null, [{ address: ip, family: 4 }]) : done(null, ip, 4),
      signal, agent: false, headers: { accept: "text/html,text/plain,text/markdown", "accept-encoding": "identity" }
    }, (res) => {
      res.on("error", reject);
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.destroy();
        try { return resolve({ location: new URL(res.headers.location, url).href }); }
        catch { return reject(new Error("invalid_redirect")); }
      }
      const type = res.headers["content-type"] ?? "";
      if (res.statusCode !== 200 || !/^text\/(plain|html|markdown)\b/i.test(type) ||
          !["identity", undefined].includes(res.headers["content-encoding"])) {
        res.destroy();
        return reject(new Error("unreadable_source"));
      }
      const chunks = [];
      let bytes = 0;
      const finish = (truncated) => resolve({ body: Buffer.concat(chunks).toString("utf8"), truncated, html: /^text\/html\b/i.test(type) });
      res.on("data", (chunk) => {
        if (bytes + chunk.length > MAX_BYTES) {
          chunks.push(chunk.subarray(0, MAX_BYTES - bytes));
          finish(true);
          res.destroy();
        } else {
          bytes += chunk.length;
          chunks.push(chunk);
        }
      });
      res.on("end", () => finish(false));
    });
    req.on("error", reject);
    req.end();
  });
}

async function resolvePublicHost(host, signal) {
  if (isIP(host)) return [host];
  let cancel;
  const aborted = new Promise((_resolve, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    signal.throwIfAborted();
    const records = await Promise.race([aborted, lookup(host, { all: true, family: 4 })]);
    return records.map(({ address }) => address);
  }
  finally { signal.removeEventListener("abort", cancel); }
}

export async function readPublicSource(input, policy, parent, { question, sectionHeading, phrases = [] } = {}) {
  const timeout = AbortSignal.timeout(8 * SECONDS);
  const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
  for (let hop = 0; hop <= 3; hop++) {
    const url = sourceUrl(input, policy);
    if (!url) throw new Error("source_out_of_scope");
    signal.throwIfAborted();
    const addresses = await resolvePublicHost(url.hostname, signal);
    if (!addresses.length || addresses.some((address) => !publicIPv4(address))) throw new Error("source_out_of_scope");
    const result = await readResponse(url, addresses[0], signal);
    if (result.location) { input = result.location; continue; }
    const { text, focused, section_heading, section_complete, ...details } = result.html ? extractHtmlText(result.body, question, sectionHeading, phrases) :
      extractTextSection(result.body, sectionHeading, phrases);
    if (sectionHeading && !section_heading) throw new Error("section_not_found");
    if (!text) throw new Error("unreadable_source");
    const excerpt = text.slice(0, 4500).replace(/[\uD800-\uDBFF\uFFFD]$/, "");
    const partial = (result.truncated && !section_complete) || text.length > excerpt.length;
    return { url: url.href, text: excerpt, truncated: partial, partial, focused, ...details,
      ...(section_heading ? { section_heading } : {}),
      fetched_at: new Date().toISOString(), sha256: createHash("sha256").update(excerpt).digest("hex") };
  }
  throw new Error("redirect_limit");
}

function candidatesFrom(items, policy, prior, side) {
  for (const item of items ?? []) {
    const url = researchUrl(item.url, policy);
    if (!url || prior.size >= MAX_CANDIDATES) continue;
    const old = prior.get(url.href);
    if (old) {
      old.cited ||= item.cited;
      old.excerpt ??= item.excerpt?.slice(0, 500) ?? null;
    } else {
      prior.set(url.href, { ...item, id: side + "-W" + (prior.size + 1), url: url.href,
        excerpt: item.excerpt?.slice(0, 500) ?? null, state: "candidate" });
    }
  }
}

const assessmentSchema = z.strictObject({
  checks: z.array(z.strictObject({ id: z.string(), question: z.string(), decision_effect: z.string().nullable(),
    answer: z.string().nullable(), sources: z.array(z.string()), next_query: z.string().nullable() })),
  memo: z.string()
});
const assessmentTask = [
  "Identify only questions whose answers could change the recommendation. Describe the concrete decision_effect for each in the approved scope.",
  "On the first assessment assign IDs Q1 to Q5. On later assessments update only the given open_checks, using their existing IDs.",
  "Set answer only when available evidence directly answers the question. A single source can be sufficient. Cite its evidence ID from verified_evidence or its exact URL in this response's structured web citations.",
  "For a decision-critical question with no supported answer, provide one short, specific next_query if a new search could answer it. Leave next_query null if there is no useful search.",
  "The assessment is a JSON object with checks and memo. Each check has id, question, decision_effect, answer, sources, and next_query. Unknown fields are not allowed. Use null for an absent answer or query, and an empty checks array if nothing could change the recommendation."
].join(" ");
const nativeSources = "Use at most two short sentences for inline citations. Prioritize the required fenced JSON assessment over prose. Keep each check concise and use the exact URL of a structured search result for every supported answer.";

function searchQuery(value) {
  return value?.normalize("NFKC").replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ").trim().replace(/\s+/g, " ").slice(0, 180) ?? "";
}

function searchKey(query) {
  return searchQuery(query.replace(/(?:^|\s)-?site:\S+/gi, " ")).toLowerCase();
}

function parseAssessment(text) {
  try {
    const raw = text?.trim() ?? "";
    if (raw.length > 40_000) return null;
    const fenced = [...raw.matchAll(/(?:^|\n)```(?:json)?[ \t]*\r?\n([\s\S]+?)\r?\n```(?=[ \t]*(?:\r?\n|$))/gi)];
    const json = fenced.length === 1 ? fenced[0][1] : raw;
    const result = assessmentSchema.parse(JSON.parse(json));
    const ids = result.checks.map((check) => check.id);
    if (ids.length > 5 || new Set(ids).size !== ids.length || result.checks.some((check) =>
      !/^Q[1-5]$/.test(check.id) || !check.question.trim() || check.question.length > 500 ||
      (check.decision_effect?.length ?? 0) > 500 || check.sources.length > 10)) return null;
    return result;
  } catch { return null; }
}

function updateChecks(existing, rows, verifiedRefs, policy) {
  const current = new Map(rows.map((row) => [row.id, row]));
  const agenda = existing ?? rows.filter((row) => row.decision_effect?.trim());
  return agenda.map((check) => {
    if (existing && check.answer) return check;
    const row = current.get(check.id);
    const evidence = [...new Set((row?.sources ?? []).map((source) => verifiedRefs.get(source) ??
      verifiedRefs.get(researchUrl(source, policy)?.href)).filter(Boolean))];
    const answer = evidence.length ? row?.answer?.trim().slice(0, 1000) || null : null;
    return { id: check.id, question: check.question.trim(), decision_effect: check.decision_effect.trim(),
      answer, evidence: answer ? evidence : [], next_query: answer ? null : searchQuery(row?.next_query) || null };
  });
}

export async function collectCommonUrls(urls, policy, read = readPublicSource) {
  const results = await Promise.all(urls.map(async (url, index) => {
    const id = "U" + (index + 1);
    if (!sourceUrl(url, policy)) return { id, url, status: "read_failed" };
    try { return { ...await read(url, policy), id, grade: "app_verified" }; }
    catch { return { id, url, status: "read_failed" }; }
  }));
  return { evidence: results.filter((row) => row.grade), failures: results.filter((row) => row.status) };
}

export function createResearch({ read = readPublicSource, now = Date.now, price } = {}) {
  return async function research(run, side, invoke, priceCall = price?.[side]) {
    const policy = run.brief.domains;
    const allowed = policy.allowed_domains ?? [];
    const blocked = policy.blocked_domains ?? [];
    const hostedAllowed = allowed.filter((domain) => !blocked.some((ancestor) => withinDomain(domain, ancestor)));
    if (allowed.length && !hostedAllowed.length) {
      return { evidence: [], candidates: [], memo: "", stats: { engine: "native", searches: 0, stop_reason: "domain_scope_empty" } };
    }
    const filters = hostedAllowed.length ? { allowed_domains: hostedAllowed } : blocked.length ? { blocked_domains: blocked } : {};
    const canUseMemo = run.brief.publicApproved && !hostedAllowed.some((domain) => blocked.some((entry) => withinDomain(entry, domain)));
    const started = now();
    const deadline = AbortSignal.any([run.controller.signal, AbortSignal.timeout(600_000)]);
    let searches = 0;
    let checks = null;
    let followup = null;
    let cost = 0;
    let stopReason;
    let stopDetail;
    let attempted = 0;
    const prior = new Map();
    const evidence = [];
    let reads = Promise.resolve();
    const queueRead = (item) => {
      if (!item || item.state !== "candidate") return;
      item.state = "queued";
      reads = reads.then(async () => {
        if (deadline.aborted || now() - started >= 600_000) { item.state = "time_limit"; return; }
        if (attempted >= 15) { item.state = "read_limit"; return; }
        attempted++;
        item.state = "reading";
        try {
          const page = await read(item.url, policy, deadline, { question: followup?.query ?? (run.brief.publicApproved ? run.brief.question : run.brief.publicQuestion) });
          if (deadline.aborted) { item.state = "read_timeout"; return; }
          item.state = "fetched";
          evidence.push({ ...page, id: item.id, title: item.title, side, grade: "app_verified", provenance: "public_research" });
        } catch (error) {
          item.state = deadline.aborted ? "read_timeout" : "read_failed";
          item.read_in_scope = error.message !== "source_out_of_scope";
        }
      });
    };
    const capture = (items) => {
      candidatesFrom(items, policy, prior, side);
      for (const found of items ?? []) {
        if (found.cited) queueRead(prior.get(researchUrl(found.url, policy)?.href));
      }
    };
    let memo = "";
    let memoTruncated = false;
    const queries = new Map();
    const searched = new Set();
    const recordQuery = (query) => {
      const key = searchKey(query);
      if (!key) return;
      if (!queries.has(key) && queries.size < 25) queries.set(key, query.slice(0, 600));
      searched.add(key);
    };
    const basic = run.brief.publicApproved
      ? { question: run.brief.question, criteria: run.brief.criteria, materials: run.brief.materials,
        ...Object.fromEntries(["scope", "settled_decisions", "constraints", "evidence_scope"].filter((key) => run.brief[key]).map((key) => [key, run.brief[key]])) }
      : { question: run.brief.publicQuestion };
    const common = run.brief.publicApproved ? (run.evidence ?? []).filter((item) => ["owner", "app_verified"].includes(item.grade)) : [];
    const verified = () => [...common, ...evidence.filter((item) => item.grade === "app_verified")];
    for (let request = 0; request < 5 && now() - started < 300_000 && !deadline.aborted; request++) {
      const task = followup ? "Perform at most one search for the specified followup check and query, then reassess the open checks."
        : "Use at most one web search if the approved evidence leaves a decision-critical question unanswered. Cite sources in the answer or memo.";
      const input = { ...basic, task: [task, assessmentTask, nativeSources].join(" "),
        open_checks: checks?.filter((check) => !check.answer) ?? null,
        verified_evidence: verified().map(researchEvidenceExcerpt),
        prior_queries: [...queries.values()], followup };
      if (followup) searched.add(searchKey(followup.query));
      const result = await invoke(input, null, [{ name: "web_search", config: { limit: 1, filters } }], deadline,
        (items) => { if (!deadline.aborted) capture(items); });
      if (result.outcome === "api_budget_exhausted") { stopReason = result.outcome; break; }
      if (result.outcome === "provider_credits_exhausted" && !request) {
        return { failure: result.outcome, stats: { engine: "native", attempted, searches, stop_reason: result.outcome } };
      }
      if (result.outcome === "provider_credits_exhausted") { stopReason = result.outcome; break; }
      if (["refused", "model_mismatch", "authentication_error", "access_denied", "invalid_request"].includes(result.outcome)) {
        await reads;
        return { evidence, candidates: [...prior.values()], memo: "", failure: result.outcome,
          stats: { engine: "native", attempted, searches, decision_checks: checks, duration_ms: now() - started,
            stop_reason: "provider_rejected", stop_detail: result.outcome } };
      }
      const count = result.usage?.web_search_requests;
      capture(result.sources);
      if (Number.isSafeInteger(count)) searches += count;
      for (const query of result.queries ?? []) recordQuery(query);
      if (priceCall && result.usage) cost += priceCall(result.usage);
      if (result.outcome === "search_tool_error") {
        stopReason = "provider_search_failed";
        stopDetail = result.search_error;
        break;
      }
      const assessment = result.outcome === "completed" ? parseAssessment(result.text) : null;
      for (const check of assessment?.checks ?? []) {
        const relevant = checks ? checks.some((priorCheck) => priorCheck.id === check.id && !priorCheck.answer) : check.decision_effect?.trim();
        if (!relevant || !check.answer?.trim()) continue;
        for (const reference of check.sources) {
          // A response can reference a structured search result even when the provider omitted its inline annotation.
          queueRead(prior.get(researchUrl(reference, policy)?.href));
        }
      }
      await reads;
      if (deadline.aborted) { stopReason = "research_time_limit"; break; }
      if (!assessment) {
        stopReason = "assessment_unavailable";
        stopDetail = result.search_error === "max_uses_exceeded" ? result.search_error :
          result.outcome === "completed" ? "invalid_assessment" : result.outcome;
        break;
      }
      const verifiedRefs = new Map();
      for (const item of verified()) {
        verifiedRefs.set(item.id, item.id);
        if (item.url) verifiedRefs.set(item.url, item.id);
      }
      for (const item of prior.values()) if (item.state === "fetched") verifiedRefs.set(item.url, item.id);
      checks = updateChecks(checks, assessment.checks, verifiedRefs, policy);
      if (canUseMemo) {
        const combined = [memo, assessment.memo].filter(Boolean).join("\n");
        memo = combined.slice(0, 8000).replace(/[\uD800-\uDBFF]$/, "");
        memoTruncated ||= memo.length < combined.length;
      }
      const open = checks.filter((check) => !check.answer);
      if (!open.length) {
        stopReason = "decision_questions_answered";
        if (!checks.length) stopDetail = "no_decision_questions";
        break;
      }
      const next = open.find((check) => check.next_query && !searched.has(searchKey(check.next_query)));
      if (!next) {
        stopReason = "no_targeted_search";
        stopDetail = open.some((check) => check.next_query) ? "repeated_query" : "no_query";
        break;
      }
      if (!Number.isSafeInteger(count)) { stopReason = "search_usage_unavailable"; break; }
      followup = { id: next.id, query: next.next_query };
    }
    await reads;
    for (const item of prior.values()) {
      if (item.state === "read_failed" && item.read_in_scope && item.excerpt) {
        evidence.push({ id: item.id, url: item.url, text: item.excerpt, title: item.title, side, partial: true, grade: "provider_cited" });
      }
    }
    return { evidence, candidates: [...prior.values()], memo, memoTruncated,
      stats: { engine: "native", attempted, searches, queries: queries.size ? [...queries.values()] : null, decision_checks: checks,
        candidates: prior.size, failed_reads: [...prior.values()].filter((item) => ["read_failed", "read_timeout"].includes(item.state)).length,
        provider_cited: evidence.filter((item) => item.grade === "provider_cited").length, memo_truncated: memoTruncated,
        duration_ms: now() - started, cost: priceCall ? cost : null,
        stop_reason: stopReason ?? (deadline.aborted || now() - started >= 300_000 ? "research_time_limit" : "research_limit"),
        ...(stopDetail ? { stop_detail: stopDetail } : {}) } };
  };
}

function coveredExcerpt(text, existing) {
  const words = (value) => documentWords(value).replace(/([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])/gu, " $1 ").trim().split(/\s+/);
  const a = words(text), b = words(existing);
  if ((" " + b.join(" ") + " ").includes(" " + a.join(" ") + " ")) return true;
  if (a.length < 5) return false;
  // Count words in shared contiguous passages, not common vocabulary.
  const triples = new Set(b.slice(2).map((_, i) => b.slice(i, i + 3).join(" ")));
  const covered = new Set();
  for (let i = 0; i + 2 < a.length; i++) if (triples.has(a.slice(i, i + 3).join(" "))) {
    covered.add(i); covered.add(i + 1); covered.add(i + 2);
  }
  return covered.size / a.length >= 0.8;
}

function requestedSection({ section_heading, required_phrases }) {
  if (typeof section_heading !== "string" || section_heading.length > 160 || !Array.isArray(required_phrases) ||
      !required_phrases.length || required_phrases.length > 3 ||
      required_phrases.some((phrase) => typeof phrase !== "string" || phrase.length > 120)) return null;
  const heading = documentWords(section_heading);
  const phrases = required_phrases.map(documentWords);
  const strong = (p, long) => cjk.test(p) ? p.replaceAll(" ", "").length >= (long ? 6 : 4) :
    p.split(" ").length >= (long ? 3 : 2) || p.length >= (long ? 12 : 6);
  return heading && phrases.every((p) => strong(p, false)) && phrases.some((p) => strong(p, true)) ? { heading, phrases } : null;
}

export function createEvidenceCollector(read = readPublicSource) {
  return async function collect(run) {
    run.evidenceResponses = [];
    const collectedIds = new Set();
    const fetched = new Map();
    for (const side of ["openai", "claude"]) {
      for (const entry of run.outputs.cross_review[side].next_checks.filter((r) => r.kind === "evidence")) {
        if (run.controller.signal.aborted) return;
        const response = { ...entry, issue_id: entry.claim_id, side, status: "not_available", reason: "source_unsupported" };
        run.evidenceResponses.push(response);
        const claim = run.claims.find(({ id }) => id === entry.claim_id);
        if (!claim) { response.reason = "unknown_issue"; continue; }
        if (!openClaim(claim)) { response.reason = "claim_settled"; continue; }
        const candidate = run.candidates.find((item) => item.id === entry.source_id);
        if (!run.brief.publicApproved) { response.reason = "not_approved_for_web"; continue; }
        if (!candidate) continue;
        const target = requestedSection(entry);
        if (!target) { response.reason = "section_required"; continue; }
        const key = JSON.stringify([candidate.url, target.heading, target.phrases]);
        if (!fetched.has(key)) {
          if (run.evidenceRequests[side] >= 5) { response.reason = "budget"; continue; }
          run.evidenceRequests[side]++;
          try {
            const page = await read(candidate.url, run.brief.domains, run.controller.signal, { sectionHeading: entry.section_heading, phrases: target.phrases });
            fetched.set(key, { page });
          } catch (error) {
            fetched.set(key, { failure: ["section_not_found", "section_not_relevant"].includes(error.message) ? error.message : "fetch_failed" });
          }
        }
        if (run.controller.signal.aborted) return;
        const { page, failure } = fetched.get(key);
        if (failure) { response.reason = failure; continue; }
        if (typeof page?.section_heading !== "string" || documentWords(page.section_heading) !== target.heading) {
          response.reason = "section_not_found";
          continue;
        }
        if (page.ambiguous_heading) response.ambiguous_heading = true;
        const body = documentWords(page.text);
        if (!body || page.ambiguous_heading || page.distinctive === false || !target.phrases.every((p) => containsPhrase(body, p))) {
          response.reason = "section_not_relevant";
          continue;
        }
        delete response.reason;
        const identical = run.evidence.find((item) => coveredExcerpt(page.text, item.text) ||
          (page.page_level && !item.partial && !item.truncated && !item.focused && !item.section_heading && item.grade !== "provider_cited" && item.url && researchUrl(item.url, {})?.href === researchUrl(page.url, {})?.href));
        if (identical) {
          response.evidence_id = identical.id;
          response.status = collectedIds.has(identical.id) ? "available" : "already_in_evidence";
          continue;
        }
        const sourceId = run.evidenceAliases?.[entry.source_id] ?? entry.source_id;
        let id = sourceId;
        for (let index = 1; run.evidence.some((item) => item.id === id); index++) id = sourceId + "-section-" + index;
        const section = { ...page, id, title: candidate.title, grade: "app_verified", provenance: "public_research",
          added_for_round: (run.round ?? 1) + 1, requested_by: side, matched_phrases: entry.required_phrases, partial: Boolean(page.partial ?? page.truncated) };
        run.evidence.push(section);
        collectedIds.add(id);
        response.evidence_id = id;
        response.status = "available";
      }
    }
  };
}
