import { bindReport, createLedger } from "./ledger.mjs";
import { renderFullRecord } from "./ledger-record.mjs";
import { normalizeRepository } from "./repository.mjs";

const BASE = "https://api.github.com/";
const repoPattern = /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/;
const ledgerToken = /^github_pat_[A-Za-z0-9_]{20,244}$/;
const visibilities = ["private", "public", "internal"];

// Checks what can be checked without writing: token format, that the repository
// exists and its issues are readable with the token, and its visibility. Write
// access is proven later by creating and reading back the run's Ledger issue.
export async function verifyLedgerConnection(nameInput, token, send = fetch) {
  const name = normalizeRepository(nameInput);
  if (!name || !repoPattern.test(name) || typeof token !== "string" || !ledgerToken.test(token)) throw new Error("invalid_ledger_credentials");
  async function read(path) {
    const url = new URL(path, BASE);
    if (url.origin !== "https://api.github.com") throw new Error("unexpected_github_endpoint");
    try {
      const response = await send(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(12_000), headers: {
        authorization: "Bearer " + token, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" } });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("ledger_access_failed");
      }
      const text = await response.text();
      if (text.length > 512_000) throw new Error("ledger_access_failed");
      return JSON.parse(text);
    } catch { throw new Error("ledger_access_failed"); }
  }
  const repo = await read("repos/" + name);
  const fullName = normalizeRepository(repo?.full_name);
  if (!fullName || !repoPattern.test(fullName) || fullName.toLowerCase() !== name.toLowerCase()) throw new Error("ledger_access_failed");
  // GitHub reports internal repositories as private: true. Reject inconsistent answers.
  if (!visibilities.includes(repo.visibility) || repo.private !== (repo.visibility !== "public")) throw new Error("ledger_access_failed");
  if (repo.has_issues !== true) throw new Error("ledger_issues_disabled");
  if (!Array.isArray(await read("repos/" + fullName + "/issues?state=all&per_page=1"))) throw new Error("ledger_access_failed");
  return { name: fullName, token, visibility: repo.visibility };
}

export function createGitHubApi(token, send = fetch, now = Date.now) {
  let holdUntil = 0;
  let lastPost;
  return async function api(method, path, payload) {
    if (!/^repos\/[\w.-]+\/[\w.-]+(?:\/issues(?:\/\d+)?(?:\/comments(?:\/\d+)?)?)?$/.test(path)) {
      throw new Error("unexpected_github_endpoint");
    }
    const listing = method === "GET" && (path.endsWith("/comments") || path.endsWith("/issues"));
    const rows = [];
    for (let page = 1; page <= (listing ? 40 : 1); page++) {
      if (now() < holdUntil) throw new Error("github_backoff");
      const url = new URL(path, BASE);
      if (listing) {
        url.searchParams.set("per_page", "100");
        url.searchParams.set("page", String(page));
        if (path.endsWith("/issues")) url.searchParams.set("state", "all");
      }
      if (method === "POST") {
        if (lastPost && now() - lastPost < 1000) await new Promise((resolve) => setTimeout(resolve, 1000 - (now() - lastPost)));
        lastPost = now();
      }
      const response = await send(url, {
        method, redirect: "error", signal: AbortSignal.timeout(20_000),
        headers: { authorization: "Bearer " + token, accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28", ...(payload ? { "content-type": "application/json" } : {}) },
        body: payload ? JSON.stringify(payload) : undefined
      });
      if ([403, 429].includes(response.status)) {
        const delay = Number(response.headers.get("retry-after")) * 1000;
        const reset = response.headers.get("x-ratelimit-remaining") === "0" ? Number(response.headers.get("x-ratelimit-reset")) * 1000 : 0;
        holdUntil = Math.max(now() + (delay || 60_000), reset);
      }
      if (!response.ok) throw new Error("github_request_failed");
      const data = await response.json();
      if (!listing) return data;
      if (!Array.isArray(data)) throw new Error("invalid_github_response");
      rows.push(...data);
      if (data.length < 100 || !response.headers.get("link")?.includes('rel="next"')) return rows;
    }
    throw new Error("github_page_limit");
  };
}

// Capture each checkpoint while its stage is current. A later checkpoint or
// final archive drains the same queue after a transient write failure.
export async function recordStage(archive, run, stage) {
  if (!run.brief.ledgerRepo || !archive?.checkpoint) return;
  const pending = run.pendingRecords ??= [];
  try {
    pending.push(archive.checkpoint(run, stage));
    while (pending.length) { await pending[0](); pending.shift(); }
    run.record = "pending";
  } catch { run.record = "record incomplete"; }
}

export function createRunArchive({ repo, token, models, modelCatalog, api = token && createGitHubApi(token) } = {}) {
  if (!api || !repoPattern.test(repo ?? "") || /\/(?:\.|\.\.)$/.test(repo)) return undefined;
  const ledger = createLedger({ api, allowedModels: modelCatalog ?? { openai: [models.openai], claude: [models.claude] } });
  async function open(run) {
    if (run.brief.ledgerRepo.toLowerCase() !== repo.toLowerCase()) throw new Error("ledger_repository_not_approved");
    const { id: runId, brief: { ledgerMode: mode } } = run;
    if (!run.ledgerIssue) {
      if (run.creationAttempted) {
        const prefix = mode === "full" ? "[Decision Council]" : "[Council execution]";
        const existing = (await api("GET", "repos/" + repo + "/issues")).filter((issue) =>
          !issue.pull_request && issue.title === prefix + " " + runId);
        if (existing.length > 1) throw new Error("ledger_duplicate_issue");
        if (existing.length) {
          await ledger.verifyIssue({ repo, runId, issue: existing[0].number, mode });
          run.ledgerIssue = existing[0].number;
        }
      }
      if (!run.ledgerIssue) {
        run.creationAttempted = true;
        run.ledgerIssue = (await ledger.create({ repo, runId, mode })).issue;
      }
    }
    run.recordUrl = "https://github.com/" + repo + "/issues/" + run.ledgerIssue;
  }
  function checkpoint(run, stage) {
    const { id: runId, brief: { ledgerMode: mode } } = run;
    const input = { repo, runId, issue: run.ledgerIssue };
    if (mode === "full") {
      const snapshot = {
        stage, brief: { ...run.brief, snapshot: undefined }, options: run.options,
        evidence: run.evidence, candidates: run.candidates, discovery: run.originalCandidates, evidence_aliases: run.evidenceAliases,
        preparation: run.preparation, past_rounds: run.pastRounds, report_revisions: run.reportRevisions,
        outputs: run.outputs, attempts: run.attempts, rounds_stop_reason: run.roundsStopReason,
        evidence_requests: run.evidenceResponses, interrupted_round: run.interruptedRound,
        outcome: run.outcome, agreement: run.agreement, report: run.report
      };
      const bodies = renderFullRecord({
        meta: { storage_mode: "full", run_id: runId, outcome: run.outcome },
        artifacts: [{ role: "app", label: "execution", kind: "original", text: JSON.stringify(snapshot, null, 2) }]
      });
      return () => ledger.archiveFull({ ...input, bodies });
    } else {
      const rows = [];
      const attempts = new Map();
      for (const call of [...(run.preparation?.attempts ?? []), ...run.attempts]) {
        const slot = [call.role, call.stage, call.round, call.report_version ?? 0].join("/");
        const attempt = (attempts.get(slot) ?? 0) + 1;
        attempts.set(slot, attempt);
        rows.push({
          record_kind: "execution", run_id: runId, provider: call.provider, side: call.side, role: call.role, stage: call.stage, round: call.round,
          report_version: call.report_version ?? 0, attempt, requested_model: call.requested_model, served_model: call.served_model,
          usage: call.usage, outcome: call.outcome, finished_at: call.finished_at
        });
      }
      for (const report of [...(run.reportRevisions ?? []).map((r) => r.report), run.report].filter(Boolean)) {
        const reportVersion = report.body.version;
        const commitment = bindReport({ runId, reportVersion, reportDigest: report.digest, key: run.recordKey });
        rows.push({ record_kind: "report_binding", run_id: runId, report_version: reportVersion, commitment });
      }
      if (stage === "finished" && run.outcome) rows.push({ record_kind: "outcome", run_id: runId, outcome: run.outcome,
        rounds_stop_reason: run.roundsStopReason ?? null });
      const verified = run.verifiedRecords ??= new Set();
      return async () => {
        for (const record of rows) {
          const key = JSON.stringify(record);
          if (verified.has(key)) continue;
          await ledger.appendMetadata({ ...input, record });
          verified.add(key);
        }
      };
    }
  }
  async function archive(run) {
    await open(run);
    await checkpoint(run, "finished")();
  }
  return Object.assign(archive, { open, checkpoint });
}
