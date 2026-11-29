import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { renderReportMarkdown } from "./report.mjs";
import { sampleGuide, sampleReport } from "./sample-report.mjs";
import { createCouncil, createDemoModels } from "./council.mjs";
import { createApiModels } from "./providers.mjs";
import { collectCommonUrls, createResearch, createEvidenceCollector } from "./research.mjs";
import { MAX_MATERIAL_LINKS } from "../web/material-links.js";
import { loadSnapshot } from "./snapshot.mjs";
import { createGitHubApi, createRunArchive, recordStage, verifyLedgerConnection } from "./github.mjs";
import { budgetPath, createBudgetStore } from "./budget.mjs";
import { createRunStore } from "./run-store.mjs";
import { createConnections } from "./connections.mjs";
import { createRepositoryAccess } from "./repository.mjs";

const HOST = "127.0.0.1";
const COOKIE_PREFIX = "council_session_";
const MAX_LOGIN_BYTES = 512;
const assets = new Map([
  ["/", ["index.html", "text/html"]],
  ["/app.js", ["app.js", "text/javascript"]],
  ["/material-links.js", ["material-links.js", "text/javascript"]],
  ["/report-language.mjs", ["report-language.mjs", "text/javascript", "src"]],
  ["/review-results.js", ["review-results.mjs", "text/javascript", "src"]],
  ["/style.css", ["style.css", "text/css"]]
].map(([path, [file, type, directory = "web"]]) => [path, { body: readFileSync(new URL(`../${directory}/${file}`, import.meta.url)), type }]));

const csp = [
  "default-src 'self'", "connect-src 'self'", "style-src 'self'",
  "img-src 'none'", "object-src 'none'", "media-src 'none'", "base-uri 'none'",
  "form-action 'self'", "frame-ancestors 'none'"
].join("; ");

function noStore(res, type) {
  res.setHeader("Content-Type", type + "; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Security-Policy", csp);
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-DNS-Prefetch-Control", "off");
}

function respond(res, status, type, body) {
  noStore(res, type);
  res.statusCode = status;
  res.end(body);
}

function json(res, status, data) {
  respond(res, status, "application/json", JSON.stringify(data));
}

function matches(value, expected) {
  if (typeof value !== "string" || !expected) return false;
  const actual = Buffer.from(value);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function readJson(req, limit = MAX_LOGIN_BYTES) {
  if (req.headers["content-type"]?.split(";", 1)[0]?.trim() !== "application/json") return undefined;
  if (Number(req.headers["content-length"]) > limit) return undefined;
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return undefined;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  } catch {
    return undefined;
  }
}

export function createLocalApp({ provider: suppliedProvider, connections = createConnections(),
  repositoryAccess = createRepositoryAccess(), runStore = createRunStore(), modelSend, budget: givenBudget, initialMode, github = {}, ...options } = {}) {
  const code = randomBytes(16).toString("hex");
  let unusedCode = Buffer.from(code);
  let session;
  const reportMarkdown = renderReportMarkdown(sampleReport);
  const dynamic = suppliedProvider === undefined;
  const provider = dynamic ? createApiModels(process.env, modelSend, connections.key) : suppliedProvider;
  const keysReady = () => dynamic ? connections.ready() : Boolean(provider);
  const saveMode = dynamic && initialMode === undefined;
  let executionMode = initialMode ?? (dynamic ? connections.executionMode() ?? "demo" : "live");
  if (!keysReady()) executionMode = "demo";
  const enabled = () => executionMode === "live" && keysReady();
  let ownedBudget;
  const getBudget = () => givenBudget ?? (provider?.estimate ? (ownedBudget ??= createBudgetStore(budgetPath())) : undefined);
  // The Ledger uses only the connection saved in Settings. Every GitHub call
  // resolves the current connection, so deleting or replacing it takes effect
  // at once, and a run never writes to a repository other than its own.
  let ledgerApi, ledgerArchive, ledgerVerifying = false;
  const ledgerCall = (repo) => (method, path, payload) => {
    const connection = connections.ledger();
    if (connection?.name !== repo) throw new Error("ledger_unavailable");
    if (ledgerApi?.connection !== connection) ledgerApi = { connection, api: createGitHubApi(connection.token, github.send, github.now) };
    return ledgerApi.api(method, path, payload);
  };
  function currentArchive(run) {
    const repo = connections.ledger()?.name;
    if (!repo || run.brief.ledgerRepo !== repo) throw new Error("ledger_unavailable");
    if (ledgerArchive?.repo !== repo) ledgerArchive = { repo, archive: createRunArchive({
      repo, api: ledgerCall(repo), models: provider.models, modelCatalog: provider.modelCatalog }) };
    return ledgerArchive.archive;
  }
  const archive = options.archive ?? (provider ? Object.assign(async (run) => currentArchive(run)(run), {
    open: async (run) => currentArchive(run).open(run),
    checkpoint: (run, stage) => currentArchive(run).checkpoint(run, stage)
  }) : undefined);
  const ledgerConnection = () => archive ? connections.ledger() : undefined;
  function ledgerAllowed(repo, mode) {
    const connection = ledgerConnection();
    if (!connection || repo !== connection.name || !["metadata_only", "full"].includes(mode)) throw new Error("ledger_unavailable");
    if (mode === "full" && connection.visibility !== "private") throw new Error("ledger_private_required");
  }
  const demoModels = createDemoModels();
  const modelDefaults = provider?.models ?? demoModels.models;
  const modelCatalog = provider?.modelCatalog ?? Object.fromEntries(Object.entries(modelDefaults).map(([side, model]) => [side, [model]]));
  const demo = createCouncil({ ...demoModels, modelCatalog, saveResult: (r) => runStore.save({ ...r, execution_mode: "demo" }), ...options });
  let real;
  function getReal() {
    if (!real) {
      const budget = getBudget();
      const research = options.research ?? (provider?.price ? createResearch({ price: provider.price }) : undefined);
      real = { research, council: createCouncil({ ...provider, research, budget, archive, saveResult: (r) => runStore.save({ ...r, execution_mode: "live" }),
        collect: options.collect ?? createEvidenceCollector(), ...options }) };
    }
    return real;
  }
  const ledgerIntents = new Map();
  function ledgerIntent(id, selection) {
    if (!id) return;
    const intent = ledgerIntents.get(id);
    if (!intent || !intent.ledgerIssue || intent.started || intent.brief.ledgerRepo !== ledgerConnection()?.name ||
      (selection && (selection.ledgerRepo !== intent.brief.ledgerRepo ||
      (selection.ledgerMode ?? "metadata_only") !== intent.brief.ledgerMode))) throw new Error("ledger_unavailable");
    return intent;
  }
  const repositoryReviews = new Map();
  const clock = options.now ?? Date.now;
  function pruneRepositoryReviews() {
    for (const [id, review] of repositoryReviews) {
      if (clock() - review.createdAt > 3_600_000 || connections.repository(review.name) !== review.connection) repositoryReviews.delete(id);
    }
  }
  function clearBudgetLimitedExpansions() {
    for (const review of repositoryReviews.values()) {
      if (review.expansion?.budgetLimited) delete review.expansion;
    }
  }
  let selecting = 0;
  const config = () => {
    const live = enabled();
    const research = live && getReal().research;
    const ledger = live ? ledgerConnection() : undefined;
    return { runStorage: runStore.status(), demo: !live, modelKeysReady: keysReady(), models: live ? provider.models : null, modelDefaults, modelCatalog, web: Boolean(research),
      budget: live && Boolean(getBudget()), repository: live,
      ledger: Boolean(ledger), ledgerRepo: ledger?.name ?? null, ledgerVisibility: ledger?.visibility ?? null };
  };
  const withMode = (result, council) => ({ ...result, execution_mode: council === demo ? "demo" : "live" });
  const server = createServer(async (req, res) => {
    try {
      const port = server.address()?.port;
      const host = HOST + ":" + port;
      const cookieName = COOKIE_PREFIX + port;
      if (req.headers.host !== host) return json(res, 403, { error: "Invalid Host" });
      const path = req.url;
      if (req.method === "GET" && assets.has(path)) {
        const { body, type } = assets.get(path);
        return respond(res, 200, type, body);
      }
      if (req.method === "POST" && path === "/api/session") {
        if (req.headers.origin !== "http://" + host) return json(res, 403, { error: "Invalid Origin" });
        const candidate = (await readJson(req))?.code;
        if (!matches(candidate, unusedCode)) return json(res, 401, { error: "Invalid or used access code" });
        unusedCode = undefined;
        session = Buffer.from(randomBytes(32).toString("hex"));
        res.setHeader("Set-Cookie", cookieName + "=" + session.toString() + "; HttpOnly; SameSite=Strict; Path=/");
        return json(res, 200, { authenticated: true });
      }
      const cookie = req.headers.cookie?.split(/;\s*/).find((entry) => entry.startsWith(cookieName + "="));
      if (path?.startsWith("/api/") && !matches(cookie?.slice(cookieName.length + 1), session)) {
        return json(res, 401, { error: "Local session required" });
      }
      if (req.method === "GET" && (path === "/api/sample" || path === "/api/sample/report.md")) {
        if (path === "/api/sample") return json(res, 200, { ...sampleReport, guide: sampleGuide });
        res.setHeader("Content-Disposition", 'attachment; filename="council-sample.md"');
        return respond(res, 200, "text/markdown", reportMarkdown);
      }
      const live = enabled();
      if (path === "/api/config" && req.method === "GET") return json(res, 200, config());
      if (path === "/api/settings" && req.method === "GET") return json(res, 200, connections.status());
      if (path === "/api/budget" && req.method === "GET" && live && getBudget()) return json(res, 200, getBudget().status());
      const run = /^\/api\/runs\/([a-f0-9-]{36})(?:\/(actions|report\.md|export\.json))?$/.exec(path);
      const runCouncil = run && (real?.council.get(run[1]) ? real.council : demo);
      if (req.method === "POST" && path?.startsWith("/api/")) {
        if (req.headers.origin !== "http://" + host) return json(res, 403, { error: "Invalid Origin" });
        const input = await readJson(req, 256_000);
        if (!input || typeof input !== "object") return json(res, 400, { error: "invalid_input" });
        try {
          const live = enabled();
          if (path === "/api/settings/storage") {
            runStore.configure(input.enabled);
            return json(res, 200, runStore.status());
          }
          if (path === "/api/settings/mode") {
            if (!["demo", "live"].includes(input.mode)) throw new Error("invalid_input");
            if (input.mode === "live" && !keysReady()) throw new Error("model_keys_required");
            if (input.mode === "demo" && live && (real?.council.hasModelWork() || selecting)) throw new Error("execution_mode_in_use");
            let modeSaved = true;
            if (saveMode) {
              try { connections.saveExecutionMode(input.mode); }
              catch { modeSaved = false; }
            }
            executionMode = input.mode;
            return json(res, 200, { ...config(), modeSaved });
          }
          if (path === "/api/settings/models") {
            if (real?.council.hasModelWork() || selecting) throw new Error("model_keys_in_use");
            connections.saveModels(input);
            if (!keysReady()) executionMode = "demo";
            return json(res, 200, connections.status());
          }
          if (path === "/api/settings/repositories") {
            if (input.remove === true) connections.removeRepository(input.name);
            else connections.saveRepository(await repositoryAccess.verify(input.name, input.token));
            return json(res, 200, connections.status());
          }
          if (path === "/api/settings/ledger") {
            if (Object.keys(input).some((key) => !["name", "token", "remove"].includes(key))) throw new Error("invalid_input");
            if (input.remove === true) connections.removeLedger();
            else {
              if (ledgerVerifying) throw new Error("capacity");
              ledgerVerifying = true;
              try { connections.saveLedger(await verifyLedgerConnection(input.name, input.token, github.send)); }
              finally { ledgerVerifying = false; }
            }
            return json(res, 200, connections.status());
          }
          const expectedMode = req.headers["x-council-mode"];
          if (expectedMode !== undefined && expectedMode !== (live ? "live" : "demo")) throw new Error("execution_mode_changed");
          const budget = live && getBudget();
          if (path === "/api/review-estimate") return json(res, 200, { estimate: live ? getReal().council.estimateReview(input) : null });
          if (path === "/api/budget" && budget) {
            const limits = budget.setLimits(input);
            clearBudgetLimitedExpansions();
            return json(res, 200, limits);
          }
          if (path === "/api/budget/reset" && budget) {
            const limits = budget.resetUsage();
            clearBudgetLimitedExpansions();
            return json(res, 200, limits);
          }
          if (path === "/api/ledger-intents") {
            if (!live || !archive?.open) throw new Error("ledger_unavailable");
            ledgerAllowed(input.ledgerRepo, input.ledgerMode);
            for (const [id, entry] of ledgerIntents) if (clock() - entry.createdAt > 3_600_000) ledgerIntents.delete(id);
            const clientId = input.request_id;
            if (typeof clientId !== "string" || !/^[a-f0-9-]{36}$/.test(clientId)) throw new Error("invalid_input");
            let intent = [...ledgerIntents.values()].find((entry) => entry.clientId === clientId);
            if (!intent) {
              if (ledgerIntents.size >= 32) throw new Error("capacity");
              intent = { id: randomUUID(), clientId, brief: { ledgerRepo: input.ledgerRepo, ledgerMode: input.ledgerMode }, createdAt: clock(), attempts: [] };
              ledgerIntents.set(intent.id, intent);
            }
            if (intent.started || intent.brief.ledgerMode !== input.ledgerMode || intent.brief.ledgerRepo !== input.ledgerRepo) throw new Error("ledger_unavailable");
            try { intent.opening ??= archive.open(intent); await intent.opening; }
            catch { delete intent.opening; throw new Error("ledger_start_failed"); }
            return json(res, 201, { id: intent.id });
          }
          if (path === "/api/briefs/structure") {
            const { repository, ledger_intent: intentId, ...briefInput } = input;
            const intent = ledgerIntent(intentId);
            if (!repository) return json(res, 200, await (live ? getReal().council : demo).formatBrief(briefInput, undefined, intent));
            if (typeof briefInput.text !== "string" || !briefInput.text.trim() || briefInput.text.length > 30_000) throw new Error("invalid_input");
            if (!live || !budget) throw new Error("model_keys_required");
            const connection = connections.repository(repository);
            if (!connection) throw new Error("repository_not_connected");
            if (selecting >= 2) throw new Error("capacity");
            selecting++;
            try {
              const { files, ...snapshot } = await repositoryAccess.candidates(connection, briefInput.text);
              if (connections.repository(repository) !== connection) throw new Error("repository_not_connected");
              const { file_ids, reasons, ...result } = await getReal().council.formatBrief(briefInput, {
                ...snapshot, files: files.map(({ id, path, size }) => ({ id, path, size, extension: path.split(".").at(-1) }))
              }, intent);
              const blobs = new Map();
              const { files: evidence, skipped } = await repositoryAccess.evidence(connection, { ...snapshot, files }, file_ids, blobs);
              if (connections.repository(repository) !== connection) throw new Error("repository_not_connected");
              pruneRepositoryReviews();
              if (repositoryReviews.size >= 32) repositoryReviews.delete(repositoryReviews.keys().next().value);
              const id = randomUUID();
              repositoryReviews.set(id, { ...snapshot, files, skipped, evidence, reasons, blobs, formatter: result.formatter, formatterModel: result.formatter_model,
                formattingId: result.formatting_id, intentId, connection, createdAt: clock() });
              return json(res, 200, { ...result, repository_review_id: id });
            } finally { selecting--; }
          }
          if (path === "/api/preparations") {
            const { repository_review_id: reviewId, formatting_id: formattingId, assess_files: assessFiles, preview_id: previewId, ledger_intent: intentId, ...brief } = input;
            const intent = ledgerIntent(intentId, brief);
            if (brief.ledgerRepo && (formattingId || reviewId) && !intent) throw new Error("ledger_unavailable");
            if (brief.ledgerRepo && (!live || !archive)) throw new Error("ledger_unavailable");
            if (brief.ledgerRepo) ledgerAllowed(brief.ledgerRepo, brief.ledgerMode ?? "metadata_only");
            if ((brief.repositoryResearch && !live) || (brief.research === "web" && (!live || !getReal().research))) throw new Error("research_unavailable");
            pruneRepositoryReviews();
            const review = reviewId && repositoryReviews.get(reviewId);
            if (reviewId && !review) throw new Error("repository_review_expired");
            if (review && review.intentId !== intentId) throw new Error("ledger_unavailable");
            if (review && !live) throw new Error("model_keys_required");
            const prior = assessFiles && review?.previews?.get(previewId);
            if (assessFiles !== undefined && (!prior || prior.brief !== JSON.stringify(brief) ||
                !Array.isArray(assessFiles) || !assessFiles.length || new Set(assessFiles).size !== assessFiles.length ||
                assessFiles.some((id) => !prior.ids.includes(id)))) throw new Error("invalid_input");
            const urls = brief.urls ?? [];
            if (!Array.isArray(urls) || urls.length > MAX_MATERIAL_LINKS || urls.some((url) => typeof url !== "string")) throw new Error("invalid_input");
            const evidence = assessFiles ? [] : brief.snapshot ? await loadSnapshot(brief.snapshot).catch(() => { throw new Error("snapshot_unavailable"); }) : [];
            const web = assessFiles ? { evidence: [], failures: prior.failures } : await collectCommonUrls(urls, {}, options.readSource);
            if (enabled() !== live) throw new Error("execution_mode_changed");
            const council = live ? getReal().council : demo;
            const sources = assessFiles ? prior.sources : [...evidence, ...web.evidence];
            if (!review) return json(res, 201, council.prepare(brief, sources, web.failures, undefined, formattingId, [], intent));
            const connected = () => connections.repository(review.name) === review.connection;
            if (!connected()) throw new Error("repository_review_expired");
            function preview(rows, assessment, attempts) {
              const prepared = council.prepare(brief, [...sources, ...rows], web.failures, {
                name: review.name, branch: review.branch, revision: review.revision, skipped: review.skipped, reasons: review.reasons, assessment
              }, review.formattingId, attempts, intent);
              review.previews ??= new Map();
              if (review.previews.size >= 32) review.previews.delete(review.previews.keys().next().value);
              review.previews.set(prepared.id, { sources, failures: web.failures, ids: rows.map((r) => r.id), brief: JSON.stringify(brief) });
              return json(res, 201, prepared);
            }
            if (assessFiles === undefined) return preview(review.evidence.filter((r) => !r.id.startsWith("RS")), undefined, []);
            if (review.evidence.length >= 12) throw new Error("repository_scope_limit");
            const approved = review.evidence.filter((r) => assessFiles.includes(r.id));
            const key = createHash("sha256").update(JSON.stringify([brief, assessFiles, sources.map(({ id, path, url, text }) => [id, path, url, text])])).digest("hex");
            if (review.expansion?.key !== key) {
              if (review.expansion?.pending) throw new Error("capacity");
              if (selecting >= 2) throw new Error("capacity");
              selecting++;
              const read = (target, included) => connected()
                ? repositoryAccess.evidenceSection(review.connection, review, target, included, review.blobs)
                : null;
              const expansion = { key, pending: true, task: null };
              review.expansion = expansion;
              expansion.task = Promise.resolve().then(() => council.expandRepositoryEvidence(brief, sources, { ...review, evidence: approved, files: review.files.filter((file) =>
                !review.evidence.some((r) => r.path === file.path && !assessFiles.includes(r.id))) }, read)).then((result) => {
                expansion.budgetLimited = result.assessment.status === "budget_limited";
                return result;
              }, (error) => {
                if (review.expansion === expansion) delete review.expansion;
                throw error;
              }).finally(() => { expansion.pending = false; selecting--; });
            }
            const expanded = await review.expansion.task;
            if (!connected()) throw new Error("repository_review_expired");
            const selected = expanded.evidence.map((item) => {
              const known = review.evidence.find((r) => r.path === item.path && r.range_start === item.range_start && r.range_end === item.range_end);
              if (known) return known;
              const id = "RS" + (review.evidence.filter((r) => r.id.startsWith("RS")).length + 1);
              const added = { ...item, id };
              review.reasons[id] = expanded.reasons[item.id];
              review.evidence.push(added);
              return added;
            });
            review.audit ??= new Map();
            review.audit.set(key, expanded.attempts);
            if (intent && archive?.checkpoint && !intent.assessments?.has(key)) {
              intent.assessments ??= new Set();
              intent.attempts = [...intent.attempts.filter((a) => a.stage !== "assessing_repository"), ...[...review.audit.values()].flat()];
              await recordStage(archive, intent, "assessing_repository");
              intent.assessments.add(key);
            }
            return preview(selected, { ...expanded.assessment, initial_count: selected.filter((r) => !r.id.startsWith("RS")).length,
              added_count: selected.filter((r) => r.id.startsWith("RS")).length }, [...review.audit.values()].flat());
          }
          if (path === "/api/runs") {
            const preparedInReal = real?.council.hasPreparation(input.preparation_id) ?? false;
            if (preparedInReal !== live && (preparedInReal || demo.hasPreparation(input.preparation_id))) throw new Error("execution_mode_changed");
            const council = live ? getReal().council : demo;
            return json(res, 202, withMode(council.start(input.preparation_id, input.excluded_repository_files, input.web_approval), council));
          }
          if (run?.[2] === "actions") {
            if (runCouncil !== demo && !live && !["cancel", "finish"].includes(input.action)) throw new Error("execution_mode_changed");
            return json(res, 200, runCouncil.action(run[1], input));
          }
        } catch (error) {
          const code = ["version_conflict", "capacity", "preparation_expired", "run_not_found", "invalid_action",
            "budget_exhausted", "public_question_required", "web_agenda_not_allowed", "snapshot_unavailable", "ledger_unavailable", "ledger_start_failed", "research_unavailable",
            "ledger_private_required", "ledger_not_connected", "invalid_ledger_credentials", "ledger_access_failed", "ledger_issues_disabled",
            "invalid_budget", "budget_in_use", "api_budget_exhausted", "provider_credits_exhausted", "api_pricing_required", "brief_format_failed", "output_limit",
            "formatter_budget_exhausted", "invalid_credentials", "credential_storage_failed", "model_keys_in_use", "model_unavailable",
            "execution_mode_in_use", "execution_mode_changed",
            "model_keys_required", "model_credentials_rejected", "repository_not_connected", "repository_connection_limit", "invalid_repository_credentials",
            "repository_access_failed", "repository_scope_limit", "repository_review_expired", "formatting_expired"].includes(error.message) ? error.message : "invalid_input";
          return json(res, code === "version_conflict" ? 409 : 400, { error: code });
        }
      }
      if (req.method === "GET" && run) {
        const result = runCouncil.get(run[1]);
        if (!result) return json(res, 404, { error: "run_not_found" });
        if (!run[2]) return json(res, 200, withMode(result, runCouncil));
        if (run[2] === "export.json") {
          if (!["finished", "cancelled", "waiting_for_owner"].includes(result.phase)) return json(res, 409, { error: "run_in_progress" });
          res.setHeader("Content-Disposition", 'attachment; filename="' + run[1] + '.json"');
          return json(res, 200, withMode(runCouncil.export(run[1]), runCouncil));
        }
        if (run[2] === "report.md" && result.report) {
          res.setHeader("Content-Disposition", 'attachment; filename="' + run[1] + '.md"');
          return respond(res, 200, "text/markdown", renderReportMarkdown(result.report, withMode(result, runCouncil)));
        }
      }
      return json(res, 404, { error: "Not found" });
    } catch {
      if (!res.headersSent && !res.destroyed) json(res, 500, { error: "Request failed" });
    }
  });
  const expiry = setInterval(() => { real?.council.expire(); demo.expire(); }, 60_000);
  expiry.unref();
  server.on("close", () => { clearInterval(expiry); ownedBudget?.close(); });
  server.requestTimeout = 10_000;
  return { server, code };
}

export async function listenLoopback(server, port = 0) {
  for (let attempt = 0; attempt < 8; attempt++) {
    server.listen(port, HOST);
    await once(server, "listening");
    const origin = "http://" + HOST + ":" + server.address().port;
    try {
      // An available TCP port can still be blocked by Fetch and browsers.
      await fetch(origin, { method: "HEAD", signal: AbortSignal.timeout(4000) });
      return origin;
    } catch (error) {
      await new Promise((resolve) => server.close(resolve));
      if (error.cause?.message !== "bad port") throw error;
      if (port) throw new Error("browser_blocked_port");
    }
  }
  throw new Error("no_browser_compatible_port");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.COUNCIL_PORT ?? 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    process.stderr.write("COUNCIL_PORT must be an integer from 0 to 65535.\n");
    process.exitCode = 1;
  } else {
    const { server, code } = createLocalApp();
    try {
      const origin = await listenLoopback(server, port);
      process.stdout.write("Decision Council: " + origin + "\n");
      process.stdout.write("One-time local access code: " + code + "\n");
    } catch (error) {
      if (error.code === "EADDRINUSE") {
        process.stderr.write("Decision Council could not start because port " + port + " is in use. Set COUNCIL_PORT=0 to choose an available port.\n");
      } else if (error.message === "browser_blocked_port") {
        process.stderr.write("Browsers block port " + port + ". Set COUNCIL_PORT=0 to choose a compatible port.\n");
      } else {
        process.stderr.write("Decision Council could not start (" + (error.code ?? "loopback_unavailable") + ").\n");
      }
      process.exitCode = 1;
    }
  }
}
