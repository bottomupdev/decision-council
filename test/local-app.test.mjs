import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createLocalApp as localApp, listenLoopback } from "../src/server.mjs";
import { createDemoModels } from "../src/council.mjs";
import { runPilot } from "../scripts/pilot.mjs";
import { createApiModels } from "../src/providers.mjs";
import { createBudgetStore } from "../src/budget.mjs";
import { githubRepositoryLink, materialLinks, referencedRepositories } from "../web/material-links.js";
import { createConnections, windowsConnectionStore } from "../src/connections.mjs";
import { createRepositoryAccess } from "../src/repository.mjs";
import { createResearch } from "../src/research.mjs";

import { createRunStore } from "../src/run-store.mjs";
const testRuns = await mkdtemp(join(tmpdir(), "council-http-runs-"));
after(() => rm(testRuns, { recursive: true, force: true }));
const createLocalApp = (options) => localApp({ runStore: createRunStore(testRuns), ...options });

test("common links preserve HTTPS destinations in prose and Markdown and deduplicate pasted links", () => {
  const text = "요금: https://example.org/pricing#teams. [도움말](https://example.org/wiki/Team_(plan)?language=ko)도 참고. " +
    "「https://example.net/안내」와 <https://example.net/features?a=1&b=2>도 비교. http://example.org/skip";
  assert.deepEqual(materialLinks(text + "\nhttps://example.org/pricing\nhttps://example.com/new"), [
    "https://example.org/pricing", "https://example.org/wiki/Team_(plan)?language=ko",
    "https://example.net/%EC%95%88%EB%82%B4", "https://example.net/features?a=1&b=2", "https://example.com/new"
  ]);
  assert.deepEqual(referencedRepositories("https://github.com/example/private/blob/main/README.md and example/private.", ["Example/Private"]), ["Example/Private"]);
  assert.deepEqual(referencedRepositories("https://other.example/example/private", ["Example/Private"]), []);
  assert.equal(githubRepositoryLink("https://github.com/Example/Private.git"), "example/private");
});

test("Windows settings persist using the current user's protection and never store plaintext credentials", { skip: process.platform !== "win32" }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "council-connection-test-"));
  try {
    const store = windowsConnectionStore({ LOCALAPPDATA: directory });
    const openai = "fixture-openai-key";
    const token = "github_pat_fixture_internal_access";
    const original = createConnections({ env: {}, store });
    original.saveModels({ openai, claude: "fixture-anthropic-key" });
    original.saveRepository({ name: "example/private", branch: "문서", token });
    const ledgerToken = "github_pat_fixture_ledger_access";
    original.saveLedger({ name: "example/ledger", token: ledgerToken, visibility: "private" });
    original.saveExecutionMode("live");
    const disk = await readFile(join(directory, "DecisionCouncil", "connections.dpapi"), "utf8");
    assert.ok(disk && !disk.includes(openai) && !disk.includes(token) && !disk.includes(ledgerToken) && !disk.includes("example/ledger"));
    const reopened = createConnections({ env: {}, store });
    assert.equal(reopened.key("openai"), openai);
    assert.equal(reopened.executionMode(), "live");
    assert.deepEqual(reopened.status().repositories, [{ name: "example/private", branch: "문서" }]);
    assert.equal(reopened.repository("EXAMPLE/PRIVATE").token, token);
    assert.deepEqual(reopened.ledger(), { name: "example/ledger", token: ledgerToken, visibility: "private" });
    assert.deepEqual(reopened.status().ledger, { name: "example/ledger", visibility: "private", status: "saved" });
    reopened.removeLedger();
    assert.equal(createConnections({ env: {}, store }).ledger(), undefined);
    reopened.saveModels({ openai: null });
    const downgraded = createConnections({ env: {}, store });
    assert.equal(downgraded.ready(), false);
    assert.equal(downgraded.executionMode(), "demo");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("settings connect a scoped GitHub repo and the selected formatter chooses only eligible files for approval", async () => {
  const repo = "example/private";
  const token = "github_pat_fixture_internal_access";
  const openaiKey = "fixture-openai-key";
  const claudeKey = "fixture-anthropic-key";
  const revision = "a".repeat(40);
  const tree = "b".repeat(40);
  const agenda = "Compare storage choices with https://github.com/example/private";
  const budget = createBudgetStore(":memory:");
  const demo = createDemoModels();
  const githubReads = [];
  const modelReads = [];
  let formattingGate;
  const blobs = new Map();
  function file(path, text, mode = "100644") {
    const bytes = Buffer.from(text);
    const oid = createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
    blobs.set(oid, { sha: oid, size: bytes.length, encoding: "base64", content: bytes.toString("base64") });
    return { path, sha: oid, type: "blob", mode, size: bytes.length };
  }
  const files = [
    file("src/storage.js", "export const format = 'json';"),
    file("README.md", "Use this repository to compare choices."),
    file("src/details.js", "// Introductory line about the storage implementation.\n".repeat(95) + "export const decideFallback = 'manual';"),
    file("src/policy.js", "export const approvalPolicy = 'manual';"),
    file("examples/setup.txt", "database_password = 'synthetic-password'"),
    file("examples/service.txt", "test fixture: " + "xoxb-" + "synthetic" + "-token"),
    file("examples/payment.txt", "test fixture: " + "sk_" + "test_" + "aZ7".repeat(8)),
    file("examples/auth.txt", "test fixture: " + ["eyJfixture", "fixturePayload", "fixtureSignature"].join(".")),
    file(".env", "DO_NOT_SEND=fixture"),
    file("link.js", "elsewhere", "120000")
  ];
  const repositoryAccess = createRepositoryAccess(async (url, request) => {
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(request.headers.authorization, "Bearer " + token);
    assert.equal(request.redirect, "error");
    githubReads.push(url.pathname);
    const base = "/repos/" + repo;
    if (url.pathname === base) return Response.json({ full_name: repo, default_branch: "main" });
    if (url.pathname === base + "/commits/heads%2Fmain") return Response.json({ sha: revision, commit: { tree: { sha: tree } } });
    if (url.pathname === base + "/git/trees/" + tree) return Response.json({ tree: files, truncated: false });
    if (url.pathname.startsWith(base + "/git/blobs/")) return Response.json(blobs.get(url.pathname.split("/").at(-1)));
    return new Response(null, { status: 404 });
  });
  const modelSend = async (url, request) => {
    const openai = url.includes("api.openai.com");
    assert.equal(openai ? request.headers.authorization : request.headers["x-api-key"], openai ? "Bearer " + openaiKey : claudeKey);
    assert.doesNotMatch(request.body, new RegExp(token));
    const payload = JSON.parse(request.body);
    const [schema, instructions, input, max_output_tokens] = openai
      ? [payload.text.format.schema, payload.instructions, payload.input, payload.max_output_tokens]
      : [payload.output_config.format.schema, payload.system, payload.messages[0].content, payload.max_tokens];
    const fields = schema.properties;
    const stage = fields.checks ? "research" : fields.title || fields.files ? "structuring" :
      fields.report_digest ? "confirming" : fields.summaries ? "narrating" : fields.dispositions ? "cross_review" : "initial";
    const data = JSON.parse(input);
    modelReads.push({ side: openai ? "openai" : "claude", stage, input: data });
    if (stage === "structuring" && formattingGate) {
      formattingGate.started.resolve();
      await formattingGate.release.promise;
    }
    let output;
    if (stage === "structuring") {
      const paths = data.narrative.includes("fallback and approval") ? ["src/details.js"] :
        fields.title ? ["src/storage.js", "README.md"] : ["src/storage.js"];
      output = { text: JSON.stringify({
        ...(fields.title ? { title: "Storage choice", question: "Choose the storage format", criteria: "Maintainability", options: ["JSON", "Markdown"] } : {}),
        files: [...paths.map((path) => ({ id: data.repository.files.find((item) => item.path === path).id,
          reason: path === "README.md" ? "Repository overview" : "Storage implementation" })), { id: "R99", reason: "Unknown" }]
      }) };
    } else if (stage === "research") {
      const has = (text) => data.evidence.find((row) => row.text.includes(text));
      const target = (path, anchor) => ({ file_id: data.candidates.find((item) => item.path === path).id, anchors: [anchor] });
      const question = (id, question, found, next) => ({ id, question, decision_effect: "Changes which option is feasible",
        answer: found ? "The supplied code answers it" : null, evidence_ids: found ? [found.id] : [], next: found ? null : next });
      const checks = data.brief.question.includes("fallback and approval")
        ? [question("Q1", "How does fallback work?", has("export const decideFallback"), target("src/details.js", "decideFallback")),
          question("Q2", "What approval policy is used?", has("export const approvalPolicy"), target("src/policy.js", "approvalPolicy"))]
        : [question("Q1", "What storage format is configured?", has("export const format"), target("src/policy.js", "approvalPolicy"))];
      output = { text: JSON.stringify({ checks }) };
    } else {
      output = await demo.adapters[openai ? "openai" : "claude"].run({ model: payload.model, stage, instructions, input, max_output_tokens });
    }
    return Response.json(openai
      ? { model: payload.model, status: "completed", usage: { input_tokens: 100, output_tokens: 100 },
        output: [{ type: "message", content: [{ type: "output_text", text: output.text }] }] }
      : { model: payload.model, stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 100 }, content: [{ type: "text", text: output.text }] });
  };
  const { server, code } = createLocalApp({ connections: createConnections({ env: {}, store: null }), repositoryAccess, modelSend, budget });
  const origin = await listenLoopback(server);
  let cookie;
  const call = (path, payload, source = origin, mode) => fetch(origin + "/api" + path, {
    method: payload ? "POST" : "GET",
    headers: { origin: source, ...(cookie ? { cookie } : {}), ...(payload ? { "content-type": "application/json" } : {}),
      ...(mode ? { "x-council-mode": mode } : {}) },
    body: payload ? JSON.stringify(payload) : undefined
  });
  const json = async (...args) => (await call(...args)).json();
  try {
    assert.equal((await call("/settings")).status, 401);
    cookie = (await call("/session", { code })).headers.get("set-cookie").split(";", 1)[0];
    assert.equal((await json("/config")).demo, true);
    assert.equal((await json("/settings/mode", { mode: "live" })).error, "model_keys_required");
    assert.equal((await call("/settings/models", { openai: openaiKey }, "https://other.example")).status, 403);
    await json("/settings/models", { openai: openaiKey });
    assert.equal((await json("/config")).demo, true);
    await json("/settings/models", { claude: claudeKey });
    assert.equal((await json("/config")).demo, true);
    assert.equal((await json("/settings/mode", { mode: "live" })).demo, false);
    assert.equal((await call("/budget", { openai: 10, claude: 10 })).status, 200);
    assert.equal((await json("/settings/storage", { enabled: false })).enabled, false);
    assert.equal((await json("/settings/storage", { enabled: true })).enabled, true);
    const basic = { title: "Format", question: "Choose a format", options: ["JSON", "Markdown"] };
    assert.equal((await json("/preparations", { ...basic, maxRounds: 4 })).error, "invalid_input");
    const estimates = await Promise.all([1,3].map((maxRounds) => json("/review-estimate", { ...basic, maxRounds })));
    assert.ok(estimates[1].estimate.claude > estimates[0].estimate.claude);
    const liveDraft = await json("/preparations", basic);
    assert.equal((await json("/settings/mode", { mode: "demo" })).demo, true);
    assert.equal((await json("/runs", { preparation_id: liveDraft.id })).error, "execution_mode_changed");
    const mockBrief = await json("/briefs/structure", { text: "Keep the chosen format." });
    assert.equal(mockBrief.formatter, null);
    const mockDraft = await json("/preparations", basic);
    const mockRun = await json("/runs", { preparation_id: mockDraft.id });
    const mockPath = "/runs/" + mockRun.id;
    assert.equal(mockRun.execution_mode, "demo");
    let mockResult;
    for (let index = 0; index < 100; index++) {
      mockResult = await json(mockPath);
      if (mockResult.phase === "finished") break;
      await delay(5);
    }
    assert.equal(mockResult.phase, "finished");
    assert.equal(mockResult.calls, 7);
    assert.match(await (await call(mockPath + "/report.md")).text(), /Demo run/);
    assert.equal((await json(mockPath + "/export.json")).execution_mode, "demo");
    assert.equal(modelReads.length, 0);
    const remainingDemo = await json("/preparations", basic);
    assert.equal((await json("/settings/mode", { mode: "live" })).demo, false);
    assert.equal((await json("/briefs/structure", { text: "Stale demo tab" }, origin, "demo")).error, "execution_mode_changed");
    assert.equal((await json("/runs", { preparation_id: remainingDemo.id })).error, "execution_mode_changed");
    assert.equal((await json("/budget")).openai.used_usd, 0);
    assert.equal((await json("/budget")).claude.used_usd, 0);
    assert.deepEqual(await json("/settings/repositories", { name: "https://github.com/" + repo, token }), {
      storage: "session", models: { openai: "saved", claude: "saved" }, repositories: [{ name: repo, branch: "main" }], ledger: null
    });
    assert.equal((await call("/budget", { openai: 10, claude: 10 })).status, 200);
    assert.equal((await json("/briefs/structure", { text: agenda, formatter: "claude", repository: "example/elsewhere" })).error, "repository_not_connected");
    const shaped = await json("/briefs/structure", { text: agenda, formatter: "claude", repository: repo });
    assert.equal(shaped.formatter, "claude", shaped.error);
    assert.equal(modelReads.length, 1);
    for (const row of modelReads[0].input.repository.files) { assert.ok(Number.isInteger(row.size)); assert.ok(row.extension); delete row.size; delete row.extension; }
    assert.deepEqual(modelReads[0], { side: "claude", stage: "structuring", input: {
      narrative: agenda, repository: { name: repo, branch: "main", revision, files: [
        { id: "R1", path: "src/storage.js" }, { id: "R2", path: "README.md" },
        { id: "R3", path: "examples/auth.txt" }, { id: "R4", path: "examples/payment.txt" },
        { id: "R5", path: "examples/service.txt" }, { id: "R6", path: "examples/setup.txt" },
        { id: "R7", path: "src/details.js" }, { id: "R8", path: "src/policy.js" }
      ] }
    } });
    assert.equal(githubReads.filter((path) => path.includes("/git/blobs/")).length, 2);
    const repositoryBrief = { ...shaped.brief, repository_review_id: shaped.repository_review_id, research: "web" };
    const preview = await json("/preparations", repositoryBrief);
    assert.equal(modelReads.length, 1);
    assert.equal(preview.repository_review.assessment, undefined);
    assert.equal((await json("/preparations", { ...repositoryBrief, assess_files: ["R1"] })).error, "invalid_input");
    const preparation = await json("/preparations", { ...repositoryBrief, preview_id: preview.id, assess_files: ["R1", "R2"] });
    assert.equal(preparation.web_research.agenda_blocked, "repository");
    assert.equal((await json("/runs", { preparation_id: preparation.id, web_approval: { scope: "agenda" } })).error, "web_agenda_not_allowed");
    assert.equal(preparation.repository_review.revision, revision);
    assert.deepEqual(preparation.repository_review.reasons, { R1: "Storage implementation", R2: "Repository overview" });
    assert.deepEqual(preparation.evidence.map(({ path, preview }) => [path, preview]),
      [["src/storage.js", "export const format = 'json';"], ["README.md", "Use this repository to compare choices."]]);
    assert.deepEqual(preparation.repository_review.assessment, {
      status: "sufficient", calls: 1, initial_count: 2, added_count: 0, open_questions: []
    });
    await json("/preparations", repositoryBrief);
    assert.equal(modelReads.filter(({ stage }) => stage === "research").length, 1);
    const typed = { title: "Manually supplied title", question: "A different storage question", criteria: "Reviewability", options: ["One", "Two"], materials: agenda };
    formattingGate = { started: Promise.withResolvers(), release: Promise.withResolvers() };
    const selecting = json("/briefs/structure", { text: typed.question, formatter: "openai", repository: repo, repositoryOnly: true });
    try {
      await formattingGate.started.promise;
      assert.equal((await json("/settings/mode", { mode: "demo" })).error, "execution_mode_in_use");
    } finally { formattingGate.release.resolve(); }
    const selected = await selecting;
    formattingGate = undefined;
    assert.equal(selected.formatter, "openai");
    assert.equal(selected.brief, undefined);
    const typedPreview = await json("/preparations", { ...typed, repository_review_id: selected.repository_review_id });
    const typedPreparation = await json("/preparations", { ...typed, repository_review_id: selected.repository_review_id, preview_id: typedPreview.id, assess_files: ["R1"] });
    for (const [key, value] of Object.entries(typed)) assert.deepEqual(typedPreparation.brief[key], value);
    assert.deepEqual(typedPreparation.evidence.map(({ path }) => path), ["src/storage.js"]);
    assert.deepEqual(typedPreparation.repository_review.assessment, {
      status: "sufficient", calls: 1, initial_count: 1, added_count: 0, open_questions: []
    });
    assert.equal(githubReads.filter((path) => path.includes("/git/blobs/")).length, 3);
    const complex = { ...typed, question: "Decide the fallback and approval behavior" };
    const preparedComplex = await json("/briefs/structure", { text: complex.question, formatter: "claude", repository: repo, repositoryOnly: true });
    const payload = { ...complex, repository_review_id: preparedComplex.repository_review_id };
    let complexReview = await json("/preparations", payload);
    for (const expected of ["preview_new", "preview_new", "sufficient"]) {
      complexReview = await json("/preparations", { ...payload, preview_id: complexReview.id, assess_files: complexReview.evidence.map((e) => e.id) });
      assert.equal(complexReview.repository_review.assessment.status, expected);
    }
    assert.deepEqual(complexReview.evidence.map(({ path }) => path), ["src/details.js", "src/details.js", "src/policy.js"]);
    assert.ok(complexReview.evidence[0].end_line < complexReview.evidence[1].start_line);
    assert.match(complexReview.evidence[1].preview, /decideFallback/);
    assert.equal(githubReads.filter((path) => path.endsWith(files[2].sha)).length, 1);
    assert.equal((await json("/runs", { preparation_id: preparation.id, excluded_repository_files: ["R99"] })).error, "invalid_input");
    const { id } = await json("/runs", { preparation_id: preparation.id, excluded_repository_files: ["R2"] });
    let finished;
    for (let index = 0; index < 100; index++) {
      finished = await json("/runs/" + id);
      if (finished.phase === "finished") break;
      await delay(5);
    }
    assert.equal(finished.phase, "finished");
    for (const stage of modelReads.filter(({ stage }) => stage === "initial")) {
      assert.deepEqual(stage.input.evidence.map(({ id }) => id), ["E1", "R1"]);
    }
    assert.equal(modelReads.filter(({ stage }) => stage === "initial").length, 2);
    const audit = (await json("/runs/" + id + "/export.json")).preparation;
    assert.deepEqual(audit.attempts.map(({ role, stage }) => [role, stage]), [["formatter", "structuring"], ["formatter", "assessing_repository"]]);
    assert.deepEqual(audit.repository.files.map(({ path, excluded }) => [path, excluded]), [["src/storage.js", false], ["README.md", true]]);
    const connection = { name: repo, token, branch: "main" };
    const snapshot = await repositoryAccess.candidates(connection, agenda);
    const selectedSecretPaths = snapshot.files.filter(({ path }) => path.startsWith("examples/"));
    assert.equal(selectedSecretPaths.length, 4);
    assert.deepEqual(await repositoryAccess.evidence(connection, snapshot, selectedSecretPaths.map(({ id }) => id)),
      { files: [], skipped: selectedSecretPaths.map(({ path }) => path) });
    await json("/settings/repositories", { name: repo, remove: true });
    assert.equal((await json("/preparations", { ...shaped.brief, repository_review_id: shaped.repository_review_id })).error, "repository_review_expired");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    budget.close();
  }
});

test("the loopback app requires a same-origin, one-time session for report and download", async () => {
  const reads = [];
  const { server, code } = createLocalApp({ provider: null, readSource: async (url) => {
    reads.push(url);
    if (url.endsWith(".pdf")) throw new Error("unreadable_source");
    return { url, text: "Approved excerpt" };
  } });
  const origin = await listenLoopback(server);
  const { port } = server.address();
  const login = (source) => fetch(origin + "/api/session", {
    method: "POST", headers: { origin: source, "content-type": "application/json" }, body: JSON.stringify({ code })
  });
  try {
    const home = await fetch(origin);
    assert.equal(home.status, 200);
    assert.match(home.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    assert.doesNotMatch(await home.text(), new RegExp(code));
    assert.equal((await fetch(origin + "/review-results.js")).status, 200);
    assert.equal((await fetch(origin + "/api/sample")).status, 401);
    assert.equal((await fetch(origin + "/api/sample/report.md")).status, 401);
    assert.equal((await login("https://example.invalid")).status, 403);
    const badHost = await new Promise((resolve, reject) => {
      const req = request(origin, { headers: { host: "example.invalid:" + port } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.once("error", reject);
      req.end();
    });
    assert.equal(badHost, 403);
    const session = await login(origin);
    assert.equal(session.status, 200);
    const cookie = session.headers.get("set-cookie");
    assert.match(cookie, new RegExp("^council_session_" + port + "="));
    assert.match(cookie, /HttpOnly; SameSite=Strict/);
    assert.equal((await login(origin)).status, 401);
    const headers = { cookie: "council_session_" + (port + 1) + "=other; " + cookie.split(";", 1)[0] };
    const sample = await fetch(origin + "/api/sample", { headers });
    assert.equal(sample.status, 200);
    const { body: sampleBody, guide } = await sample.json();
    assert.equal(sampleBody.outcome, "pending");
    assert.equal(sampleBody.title, guide.title);
    assert.deepEqual(sampleBody.options.map(({ label }) => label), guide.options);
    assert.equal(sampleBody.claims[0].responses[0].evidence, guide.materials);
    assert.ok(sampleBody.implementation_plans[0].steps.every((step) => step.deliverable && step.pass_criteria));
    const download = await fetch(origin + "/api/sample/report.md", { headers });
    assert.match(download.headers.get("content-disposition"), /^attachment/);
    assert.match(await download.text(), /워크숍 일정 검토/);
    const post = (path, input, source = origin) => fetch(origin + "/api" + path, { method: "POST",
      headers: { ...headers, origin: source, "content-type": "application/json" }, body: JSON.stringify(input) });
    const brief = { title: "Local end-to-end", question: "Which format should be used?", options: ["Markdown", "JSON"],
      materials: "See https://example.org/documentation or https://example.org/unselected.",
      urls: ["https://example.org/documentation", "https://example.org/details.pdf", "https://127.0.0.1/"], narrator: "claude" };
    assert.equal((await post("/preparations", brief, "https://example.invalid")).status, 403);
    const preparation = await (await post("/preparations", brief)).json();
    assert.equal(preparation.evidence[0].preview, "Approved excerpt");
    assert.deepEqual(preparation.source_failures.map(({ url }) => url), brief.urls.slice(1));
    assert.deepEqual(reads, brief.urls.slice(0, 2));
    const started = await (await post("/runs", { preparation_id: preparation.id })).json();
    const path = origin + "/api/runs/" + started.id;
    assert.equal((await fetch(path + "/export.json")).status, 401);
    assert.equal((await fetch(path + "/report.md")).status, 401);
    let run;
    for (let index = 0; index < 100; index++) {
      run = await (await fetch(path, { headers })).json();
      if (run.phase === "finished") break;
      await delay(5);
    }
    assert.equal(run.outcome, "agreement");
    assert.equal(run.calls, 7);
    assert.deepEqual(run.evidence.map(({ text }) => text), [brief.materials, "Approved excerpt"]);
    const exported = await (await fetch(path + "/export.json", { headers })).json();
    assert.equal(exported.report.body.outcome, "pending");
    assert.equal(exported.confirmations.claude.fidelity, "accurate");
    assert.deepEqual(exported.agreement.option, { status: "agreed", option_id: "P1" });
    const report = await (await fetch(path + "/report.md", { headers })).text();
    assert.match(report, /\| Claude \| P1 \| Accurate \|/);
    assert.match(report, /## Proposed implementation plan/);
    assert.match(report, /\| Phase \| Deliverable \| Responsible role \| Pass criteria \| Evidence IDs \|/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("the pilot executes both narrator paths in order via the local HTTP API", async () => {
  const outputs = [];
  await runPilot({
    makeApp: () => createLocalApp({ provider: createDemoModels(), research: async () => ({ evidence: [], stats: { searches: 1 } }) }),
    pause: () => delay(5), print: (line) => { const row = JSON.parse(line); if (row.narrator) outputs.push(row); }
  });
  assert.deepEqual(outputs.map(({ narrator, phase, calls }) => [narrator, phase, calls]), [["openai", "finished", 7], ["claude", "finished", 7]]);
  assert.equal(outputs[1].research.claude.searches, 1);
});

test("the pilot preserves pending conditions or checks the opponent with explicit approval", async () => {
  for (const approveConditions of [false, true]) {
    const provider = createDemoModels();
    const claude = provider.adapters.claude;
    provider.adapters.claude = { async run(request, ...args) {
      const result = await claude.run(request, ...args);
      if (request.stage !== "confirming") return result;
      const value = JSON.parse(result.text);
      value.open_premises = [{ text: "The export can be downloaded.", otherwise_option_id: null }];
      return { ...result, text: JSON.stringify(value) };
    } };
    const outputs = [];
    await runPilot({ makeApp: () => createLocalApp({ provider, archive: false }), scenario: "openai", approveConditions,
      pause: () => delay(5), print: (value) => { const row = JSON.parse(value); if (row.narrator) outputs.push(row); } });
    const [run] = outputs;
    assert.equal(run.phase, "finished");
    assert.equal(run.outcome, approveConditions ? "conditional agreement" : "conditions pending");
    assert.equal(run.condition_agreement, approveConditions ? "agreed" : "pending");
    assert.equal(run.condition_action, approveConditions ? "check_conditions" : "finish");
    assert.equal(run.calls, approveConditions ? 8 : 7);
    assert.deepEqual(run.attempts.filter((row) => row.stage === "checking_conditions").map((row) => row.side), approveConditions ? ["openai"] : []);
  }
});

test("web approval binds to a single prepared review and starts research only for the approved scope", async () => {
  const provider = createDemoModels();
  const searches = [];
  for (const [side, adapter] of Object.entries(provider.adapters)) {
    provider.adapters[side] = { run(request, ...args) {
      if (request.stage !== "research") return adapter.run(request, ...args);
      searches.push({ side, input: JSON.parse(request.input), filters: request.tools[0].config.filters });
      return { outcome: "completed", usage: { web_search_requests: 0 }, text: JSON.stringify({ checks: [], memo: "" }) };
    } };
  }
  const source = "https://example.org/reference";
  const sourceText = "Approved source text ".repeat(100);
  const { server, code } = createLocalApp({ provider, research: createResearch(), readSource: async (url) => {
    if (url !== source) throw new Error("unreadable_source");
    return { url, text: sourceText };
  } });
  const origin = await listenLoopback(server);
  let cookie;
  async function call(path, body) {
    const response = await fetch(origin + "/api" + path, { method: body ? "POST" : "GET", headers: {
      origin, ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    if (path === "/session") cookie = response.headers.get("set-cookie").split(";", 1)[0];
    return response.json();
  }
  async function finish(id) {
    for (let index = 0; index < 100; index++) {
      const run = await call("/runs/" + id);
      if (run.phase === "finished") return run;
      await delay(5);
    }
    assert.fail("Run did not finish");
  }
  const brief = { title: "Release format", question: "Private question", criteria: "Private criteria",
    materials: "Private context", options: ["Markdown", "JSON"], research: "web", urls: [source],
    domains: { allowed_domains: ["DOCS.EXAMPLE.ORG"] } };
  const start = (id, web_approval) => call("/runs", { preparation_id: id, web_approval });
  try {
    await call("/session", { code });
    assert.equal((await call("/preparations", { ...brief, publicApproved: true })).error, "invalid_input");
    const prepared = await call("/preparations", brief);
    assert.deepEqual(prepared.web_research, { agenda_blocked: null, public_sources: [{ id: "U1", url: source, excerpt: sourceText.slice(0, 1500) }] });
    assert.deepEqual(searches, []);
    assert.equal((await start(prepared.id, { scope: "question", question: "   " })).error, "public_question_required");
    const questionOnly = await finish((await start(prepared.id, { scope: "question", question: "  What supports links?  " })).id);
    assert.equal(questionOnly.mode, "private");
    assert.equal(searches.length, 2);
    for (const { input, filters } of searches) {
      assert.equal(input.question, "What supports links?");
      assert.deepEqual(input.verified_evidence, []);
      assert.doesNotMatch(JSON.stringify(input), /Private/);
      assert.deepEqual(filters, { allowed_domains: ["docs.example.org"] });
    }
    assert.equal((await start(prepared.id, { scope: "agenda" })).id, questionOnly.id);

    const next = await call("/preparations", brief);
    const fallback = await finish((await start(next.id)).id);
    assert.equal(fallback.calls, 7);
    assert.equal(searches.length, 2);
    assert.deepEqual(fallback.evidence.map(({ text }) => text), [brief.materials, sourceText]);

    const unreadable = await call("/preparations", { ...brief, urls: ["https://example.org/unreadable"] });
    assert.equal(unreadable.web_research.agenda_blocked, "source_failure");
    assert.equal((await start(unreadable.id, { scope: "agenda" })).error, "web_agenda_not_allowed");
    assert.equal((await finish((await start(unreadable.id)).id)).calls, 7);

    const publicDraft = await call("/preparations", { ...brief, domains: { blocked_domains: ["ADS.EXAMPLE.ORG"] } });
    const publicRun = await finish((await start(publicDraft.id, { scope: "agenda" })).id);
    assert.equal(publicRun.mode, "public");
    assert.equal(searches.length, 4);
    for (const { input, filters } of searches.slice(2)) {
      assert.equal(input.question, brief.question);
      assert.equal(input.criteria, brief.criteria);
      assert.equal(input.materials, brief.materials);
      assert.deepEqual(input.verified_evidence.slice(1), publicDraft.web_research.public_sources);
      assert.deepEqual(filters, { blocked_domains: ["ads.example.org"] });
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("narrative formatting uses the selected provider, budgets once per model, and preserves the original", async () => {
  const budget = createBudgetStore(":memory:");
  const demo = createDemoModels();
  let requests = 0;
  const formatters = [];
  const draft = { title: "Record format", question: "Choose a record format", criteria: "Ease of direct editing", options: ["Markdown", "JSON"] };
  const narrative = "We need a record format. We have Markdown and JSON, and editing by hand matters most.";
  const provider = createApiModels({ OPENAI_API_KEY: "fixture", ANTHROPIC_API_KEY: "fixture" }, async (url, options) => {
    requests++;
    const openai = url.includes("api.openai.com");
    const body = JSON.parse(options.body);
    const [format, instructions, input, max_output_tokens] = openai
      ? [body.text.format.schema, body.instructions, body.input, body.max_output_tokens]
      : [body.output_config.format.schema, body.system, body.messages[0].content, body.max_tokens];
    const fields = format.properties;
    const stage = fields.title ? "structuring" : fields.report_digest ? "confirming" : fields.summaries ? "narrating" : fields.dispositions ? "cross_review" : "initial";
    const adapter = demo.adapters[openai ? "openai" : "claude"];
    if (stage === "structuring") {
      formatters.push(openai ? "openai" : "claude");
      assert.deepEqual(JSON.parse(input), { narrative });
      assert.equal(body.tools, undefined);
    }
    if (stage === "initial") assert.equal(JSON.parse(input).evidence[0].text, narrative);
    const output = stage === "structuring" ? { text: JSON.stringify(draft) } :
      await adapter.run({ model: body.model, stage, instructions, input, max_output_tokens });
    return Response.json(openai
      ? { model: body.model, status: "completed", usage: { input_tokens: 100, output_tokens: 100 },
        output: [{ type: "message", content: [{ type: "output_text", text: output.text }] }] }
      : { model: body.model, stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 100 }, content: [{ type: "text", text: output.text }] });
  });
  const { server, code } = createLocalApp({ provider, budget });
  const origin = await listenLoopback(server);
  let cookie;
  async function call(path, body, source = origin) {
    return fetch(origin + "/api" + path, { method: body ? "POST" : "GET", headers: {
      origin: source, ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  }
  try {
    assert.equal((await call("/budget")).status, 401);
    assert.equal((await call("/budget/reset", {})).status, 401);
    cookie = (await call("/session", { code })).headers.get("set-cookie").split(";", 1)[0];
    assert.equal((await call("/budget", { openai: 3, claude: 6 }, "https://example.invalid")).status, 403);
    const start = (id) => call("/runs", { preparation_id: id });
    const format = (formatter) => call("/briefs/structure", { text: narrative, formatter });
    assert.equal((await (await call("/budget")).json()).claude.limit_usd, null);
    assert.equal((await call("/budget", { openai: 1 })).status, 200);
    const estimate = provider.estimate.openai;
    provider.estimate.openai = (request) => request.outputTokens === 2000 ? 20 : estimate(request);
    assert.equal((await (await format("openai")).json()).error, "formatter_budget_exhausted");
    assert.deepEqual(formatters, []);
    provider.estimate.openai = estimate;
    const uncapped = await (await call("/budget", { openai: null })).json();
    assert.equal(uncapped.openai.limit_usd, null);
    assert.equal(uncapped.claude.limit_usd, null);
    const formatted = await Promise.all([format("openai"), format("openai")].map(async (response) => (await response).json()));
    assert.match(formatted[0].formatting_id, /^[a-f0-9-]{36}$/);
    assert.deepEqual(formatted, Array(2).fill({ brief: { ...draft, materials: narrative }, formatter: "openai",
      formatting_id: formatted[0].formatting_id }));
    assert.equal(requests, 1);
    draft.scope = "A".repeat(2001);
    const claude = await (await format("claude")).json();
    assert.equal(claude.brief.scope.length, 2000);
    assert.deepEqual(claude.truncated_fields, ["scope"]);
    assert.equal(claude.truncated, true);
    assert.equal((await call("/preparations", { ...claude.brief, scope: draft.scope })).status, 400);
    assert.equal(claude.formatter, "claude");
    assert.deepEqual(formatters, ["openai", "claude"]);
    const prepared = await (await call("/preparations", { ...claude.brief, narrator: "openai", formatting_id: claude.formatting_id })).json();
    assert.equal(requests, 2);
    const { id } = await (await start(prepared.id)).json();
    let run;
    for (let index = 0; index < 100; index++) {
      run = await (await call("/runs/" + id)).json();
      if (run.phase === "finished") break;
      await delay(5);
    }
    assert.equal(run.outcome, "agreement");
    assert.equal(run.calls, 7);
    assert.equal(requests, 9);
    assert.equal(run.options[0].label, "Markdown");
    const exported = await (await call("/runs/" + id + "/export.json")).json();
    assert.deepEqual(exported.preparation.attempts.map(({ provider, role, stage }) => ({ provider, role, stage })),
      [{ provider: "claude", role: "formatter", stage: "structuring" }]);
    const state = await (await call("/budget")).json();
    assert.equal(state.openai.used_usd, 0.006);
    assert.equal(state.claude.used_usd, 0.0096);
    assert.equal(state.openai.remaining_usd, null);
    assert.equal(state.claude.remaining_usd, null);
    const capped = await (await call("/budget", { openai: 0.005 })).json();
    assert.equal(capped.openai.remaining_usd, 0);
    assert.equal(capped.claude.limit_usd, null);
    const next = await (await call("/preparations", { ...claude.brief, narrator: "openai" })).json();
    assert.equal((await (await start(next.id)).json()).error, "api_budget_exhausted");
    assert.equal(requests, 9);
    assert.equal((await call("/budget/reset", {}, "https://example.invalid")).status, 403);
    const reset = await (await call("/budget/reset", {})).json();
    assert.equal(reset.openai.remaining_usd, 0.005);
    assert.equal(reset.claude.remaining_usd, null);
    assert.equal(reset.openai.used_usd, 0);
    assert.equal((await (await call("/runs/" + id)).json()).outcome, "agreement");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    budget.close();
  }
});

test("each role uses the selected model and same-provider reviewers retain separate claims", async () => {
  const budget = createBudgetStore(":memory:");
  const demo = createDemoModels();
  const calls = [];
  const draft = { title: "Release format", question: "Choose a format", criteria: "Reviewability", options: ["Markdown", "JSON"] };
  const provider = createApiModels({ OPENAI_API_KEY: "fixture", ANTHROPIC_API_KEY: "fixture" }, async (url, request) => {
    const side = url.includes("api.openai.com") ? "openai" : "claude";
    const payload = JSON.parse(request.body);
    const fields = (payload.text?.format ?? payload.output_config.format).schema.properties;
    const stage = fields.title ? "structuring" : fields.report_digest ? "confirming" : fields.summaries ? "narrating" : fields.dispositions ? "cross_review" : "initial";
    calls.push([side, payload.model, stage]);
    const input = payload.input ?? payload.messages[0].content;
    const result = stage === "structuring" ? { text: JSON.stringify(draft) } : await demo.adapters[side].run({
      model: payload.model, stage, instructions: payload.instructions ?? payload.system, input, max_output_tokens: payload.max_output_tokens ?? payload.max_tokens
    });
    const usage = { input_tokens: 100, output_tokens: 100 };
    return Response.json(side === "openai"
      ? { model: payload.model, status: "completed", usage, output: [{ type: "message", content: [{ type: "output_text", text: result.text }] }] }
      : { model: payload.model, stop_reason: "end_turn", usage, content: [{ type: "text", text: result.text }] });
  });
  const roles = {
    formatter: { provider: "claude", model: "claude-fable-5-2" },
    narrator: { provider: "claude", model: "claude-opus-5-5" },
    reviewer1: { provider: "openai", model: "gpt-6.2-sol" },
    reviewer2: { provider: "openai", model: "gpt-6.2-sol" }
  };
  const { server, code } = createLocalApp({ provider, budget });
  const origin = await listenLoopback(server);
  let cookie;
  async function call(path, data) {
    const response = await fetch(origin + "/api" + path, { method: data ? "POST" : "GET", headers: {
      origin, ...(cookie ? { cookie } : {}), ...(data ? { "content-type": "application/json" } : {}) }, body: data ? JSON.stringify(data) : undefined });
    if (path === "/session") cookie = response.headers.get("set-cookie").split(";", 1)[0];
    return path.endsWith(".md") ? response.text() : response.json();
  }
  try {
    await call("/session", { code });
    const config = await call("/config");
    assert.ok(config.modelCatalog.openai.includes("gpt-6.2-astra"));
    assert.ok(config.modelCatalog.claude.includes("claude-fable-5-2"));
    const invalid = { ...roles, reviewer2: { provider: "claude", model: "gpt-6.2-sol" } };
    assert.equal((await call("/preparations", { ...draft, roles: invalid })).error, "model_unavailable");
    const shaped = await call("/briefs/structure", { text: "Compare our release formats.", narrator: "claude", roles });
    assert.equal(shaped.formatter_model, roles.formatter.model);
    await call("/budget", { openai: 0 });
    const prep = await call("/preparations", { ...shaped.brief, narrator: "claude", roles });
    assert.equal(prep.same_model, true);
    assert.equal((await call("/runs", { preparation_id: prep.id })).error, "api_budget_exhausted");
    assert.equal(calls.length, 1);
    await call("/budget", { openai: prep.base_reserve_usd.openai + 0.02 });
    const { id, error } = await call("/runs", { preparation_id: prep.id });
    assert.ok(id, error);
    let run;
    for (let index = 0; index < 100; index++) {
      run = await call("/runs/" + id);
      if (run.phase === "finished") break;
      await delay(5);
    }
    assert.equal(run.phase, "finished");
    assert.deepEqual(run.report.body.roles, roles);
    assert.equal(run.report.body.same_model, true);
    assert.deepEqual(run.report.body.claims.map(({ raised_by }) => raised_by), ["openai", "claude"]);
    assert.deepEqual(calls, [["claude", "claude-fable-5-2", "structuring"],
      ["openai", "gpt-6.2-sol", "initial"], ["openai", "gpt-6.2-sol", "initial"],
      ["openai", "gpt-6.2-sol", "cross_review"], ["openai", "gpt-6.2-sol", "cross_review"],
      ["claude", "claude-opus-5-5", "narrating"],
      ["openai", "gpt-6.2-sol", "confirming"], ["openai", "gpt-6.2-sol", "confirming"]]);
    const state = await call("/budget");
    assert.equal(state.openai.used_usd, 0.0072);
    assert.equal(state.claude.used_usd, 0.0072);
    assert.match(await call("/runs/" + id + "/report.md"), /Reviewer 2 · gpt&#45;6&#46;2&#45;sol/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    budget.close();
  }
});

test("round selection and owner answers work through the local HTTP API", async () => {
  const provider = createDemoModels();
  const original = provider.adapters.openai;
  provider.adapters.openai = { async run(req, ...args) {
    const response = await original.run(req, ...args);
    if (req.stage !== "cross_review" || JSON.parse(req.input).round !== 1) return response;
    const value = JSON.parse(response.text);
    value.dispositions[0].disposition = "needs-owner";
    value.next_checks.push({ kind: "owner_question", claim_id: "O1", question: "What is the deadline?" });
    return { ...response, text: JSON.stringify(value) };
  } };
  const { server, code } = createLocalApp({ provider });
  const origin = await listenLoopback(server);
  let cookie;
  const post = (path, body) => fetch(origin + "/api/" + path, { method: "POST", headers: { origin, "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  try {
    cookie = (await post("session", { code })).headers.get("set-cookie").split(";",1)[0];
    const draft = await (await post("preparations", { title: "Schedule", question: "When?", options: ["Next week"], maxRounds: 2 })).json();
    assert.equal(draft.brief.maxRounds, 2);
    const { id } = await (await post("runs", { preparation_id: draft.id })).json();
    async function until(phase) {
      for (let i = 0; i < 100; i++) {
        const run = await (await fetch(origin + "/api/runs/" + id, { headers: { cookie } })).json();
        if (run.phase === phase) return run;
        await delay(5);
      }
      assert.fail("Expected " + phase);
    }
    const waiting = await until("waiting_for_owner");
    const [q] = waiting.owner_questions;
    assert.equal(q.question, "What is the deadline?");
    assert.equal((await post("runs/" + id + "/actions", { action: "answer_questions", action_id: "respond",
      state_version: waiting.state_version, answers: { [q.id]: "Friday" } })).status, 200);
    const done = await until("finished");
    assert.equal(done.round, 2);
    assert.equal(done.evidence.find((e) => e.added_for_round === 2).text, "Friday");
  } finally { await new Promise((resolve) => server.close(resolve)); }
});
