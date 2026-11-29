import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { createResearch, createEvidenceCollector, sourceUrl } from "../src/research.mjs";
import { createApiModels } from "../src/providers.mjs";
import { loadSnapshot } from "../src/snapshot.mjs";
import { createGitHubApi, createRunArchive } from "../src/github.mjs";
import { reviewRepositoryEvidence } from "../src/repository-review.mjs";
import { extractHtmlText } from "../src/html-text.mjs";
import { gitExecutable, windowsPowerShell } from "../src/executables.mjs";

const verifiedUrl = "https://docs.example.org/evidence";
const check = { id: "Q1", question: "Does Markdown support links?", decision_effect: "Without links, use the other format.",
  answer: null, sources: [], next_query: null };
const source = (url) => ({ url, title: "Source", cited: true, excerpt: null });
const found = (checks, sources = [], queries = ["first query"]) => ({ outcome: "completed",
  text: JSON.stringify({ checks, memo: "DO NOT IMPORT" }), sources, queries, usage: { web_search_requests: 1 } });
const webRun = (brief = {}) => ({ controller: new AbortController(), brief: { publicQuestion: "Compare formats", domains: {}, ...brief } });
const readFixture = async (url) => ({ url, text: "Markdown supports links." });

test("HTML excerpts keep relevant headings and handle long malformed markup in bounded time", () => {
  const html = `<nav>outside</nav><main><p>overview</p><!-- hidden -->
    <script>ignore script</script><style>ignore style</style><template>ignore template</template>
    <h2>Link <em>formats</em></h2><p>Use Markdown.</p></main><p>Outside again.</p>`;
  assert.deepEqual(extractHtmlText(html, "Which link formats should we use?"), { text: "Link formats Use Markdown.", focused: true });
  const sections = "<main><p>Contents: Images</p><h2>Links</h2><p>Old content.</p><h2>Images</h2><p>Use alt text.</p>" +
    "<h3>Examples</h3><p>Example markup.</p><h2>Lists</h2><p>Outside the section.</p></main>";
  assert.deepEqual(extractHtmlText(sections, null, "Images"), {
    section_heading: "Images", section_complete: true, page_level: false, distinctive: false, text: "Use alt text. Examples Example markup.", focused: true
  });
  assert.equal(extractHtmlText(sections, null, "Contents").section_heading, undefined);
  for (const piece of ["<", "<!--", "<script", "<h2>"]) {
    const payload = piece.repeat(Math.ceil(256 * 1024 / piece.length)).slice(0, 256 * 1024);
    const start = performance.now();
    extractHtmlText(payload, "Which link formats should we use?");
    assert.ok(performance.now() - start < 1000, `Malformed markup took too long for ${piece}`);
  }
});

test("native executables use absolute trusted locations and skip Git in the working folders", async () => {
  assert.equal(windowsPowerShell({ SystemRoot: "C:\\Windows" }), "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.throws(() => windowsPowerShell({ SystemRoot: "." }), /credential_storage_failed/);
  const working = await mkdtemp(join(tmpdir(), "dc-git-working-"));
  const repository = await mkdtemp(join(tmpdir(), "dc-git-repository-"));
  const trusted = await mkdtemp(join(tmpdir(), "dc-git-path-"));
  const name = process.platform === "win32" ? "git.exe" : "git";
  try {
    for (const folder of [working, repository, trusted]) await writeFile(join(folder, name), "fixture", { mode: 0o700 });
    const path = [".", working, repository, trusted].join(delimiter);
    assert.equal(await gitExecutable(repository, { PATH: path }, working), await realpath(join(trusted, name)));
    await assert.rejects(gitExecutable(repository, { PATH: [".", working, repository].join(delimiter) }, working), /git_executable_unavailable/);
  } finally {
    for (const folder of [working, repository, trusted]) await rm(folder, { recursive: true, force: true });
  }
});

test("repository assessment stops at twelve units even when a decision question remains open", async () => {
  const files = Array.from({ length: 14 }, (_, index) => ({ id: "R" + (index + 1), path: "doc" + index + ".md" }));
  const initial = files.slice(0, 6).map((file) => ({ ...file, text: file.path }));
  const reads = [];
  const result = await reviewRepositoryEvidence({
    brief: { question: "Which storage mode is feasible?" }, initial, sources: [], files,
    async invoke(request) {
      const count = JSON.parse(request.input).evidence.length;
      return { outcome: "completed", text: JSON.stringify({ checks: [{
        id: "Q1", question: "Can the files be edited in the browser?", decision_effect: "The answer determines whether to use the new format.",
        answer: null, evidence_ids: [], next: { file_id: files[count].id, anchors: [] }
      }] }) };
    },
    async read(target) {
      reads.push(target.file_id);
      const file = files.find(({ id }) => id === target.file_id);
      return { ...file, text: file.path };
    },
    fits: () => true
  });
  assert.deepEqual(reads, ["R7", "R8", "R9", "R10", "R11", "R12"]);
  assert.equal(result.evidence.length, 12);
  assert.deepEqual(result.assessment, { status: "unit_limit", initial_count: 6, added_count: 6, calls: 7,
    open_questions: ["Can the files be edited in the browser?"] });
});

test("repository assessment keeps existing evidence when funds run out and ignores targets without decision impact", async () => {
  const initial = [{ id: "R1", path: "first.md", text: "Initial evidence." }];
  const parameters = {
    brief: { question: "Is a migration needed?" }, initial, sources: [], files: [...initial, { id: "R2", path: "extra.md" }],
    async read() { throw new Error("No additional file should be read"); },
    fits: () => true
  };
  const unfunded = await reviewRepositoryEvidence({ ...parameters, async invoke() { return null; } });
  assert.equal(unfunded.assessment.status, "budget_limited");
  assert.equal(unfunded.assessment.calls, 0);
  assert.deepEqual(unfunded.evidence, initial);
  const unrelated = await reviewRepositoryEvidence({ ...parameters, async invoke() {
    return { outcome: "completed", text: JSON.stringify({ checks: [{
      id: "Q1", question: "Who named the file?", decision_effect: "", answer: null, evidence_ids: [],
      next: { file_id: "R2", anchors: [] }
    }] }) };
  } });
  assert.deepEqual(unrelated.assessment, { status: "sufficient", calls: 1, initial_count: 1, added_count: 0, open_questions: [] });
});

test("native research advances after one source answers the only decision-critical question", async () => {
  const calls = [];
  const research = createResearch({ read: readFixture });
  const result = await research(webRun(), "openai", async (input, schema, tools) => {
    calls.push({ input, schema, tools });
    return found([{ ...check, answer: "Markdown supports links.", sources: [verifiedUrl], next_query: "extra details" },
      { ...check, id: "Q2", question: "Who named Markdown?", decision_effect: null, next_query: "markdown author" }], [source(verifiedUrl)]);
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tools[0].config.limit, 1);
  assert.equal(result.stats.searches, 1);
  assert.equal(result.stats.stop_reason, "decision_questions_answered");
  assert.equal(result.evidence.length, 1);
  assert.deepEqual(result.stats.decision_checks.map(({ id, evidence }) => [id, evidence]), [["Q1", ["openai-W1"]]]);
});

test("native research follows an unresolved decision question even after collecting several sources", async () => {
  const calls = [];
  const research = createResearch({ read: readFixture });
  const result = await research(webRun(), "claude", async (input, _schema, tools) => {
    calls.push({ input, tools });
    if (calls.length === 1) return found([{ ...check, next_query: "Markdown link specification" }],
      Array.from({ length: 4 }, (_, index) => source("https://docs.example.org/background/" + index)));
    return found([{ ...check, answer: "Markdown supports links.", sources: [verifiedUrl] },
      { ...check, id: "Q2", question: "What other features could we search for?", next_query: "other features" }],
    [source(verifiedUrl)], ["Markdown link specification"]);
  });
  assert.equal(calls.length, 2);
  assert.ok(calls.every(({ tools }) => tools[0].config.limit === 1));
  assert.equal(calls[1].input.verified_evidence.length, 4);
  assert.deepEqual(calls[1].input.followup, { id: "Q1", query: "Markdown link specification" });
  assert.equal(result.stats.searches, 2);
  assert.equal(result.stats.stop_reason, "decision_questions_answered");
  assert.deepEqual(result.stats.decision_checks.map(({ id }) => id), ["Q1"]);
});

test("an unsupported answer stays open, and a repeated query cannot trigger another search", async () => {
  const visits = [];
  const research = createResearch({ read: async (url) => { visits.push(url); return readFixture(url); } });
  const result = await research(webRun(), "openai", async () => found([{ ...check, answer: "Unverified answer",
    sources: ["https://docs.example.org/unregistered"], next_query: "  Compare Formats! " }], [source(verifiedUrl)],
  ["compare formats site:docs.example.org"]));
  assert.equal(result.stats.searches, 1);
  assert.equal(result.stats.stop_reason, "no_targeted_search");
  assert.equal(result.stats.stop_detail, "repeated_query");
  assert.equal(result.stats.decision_checks[0].answer, null);
  assert.deepEqual(visits, [verifiedUrl]);
});

test("an assessment can reference a structured search result without an inline citation", async () => {
  const visits = [];
  const research = createResearch({ read: async (url) => { visits.push(url); return readFixture(url); } });
  const result = await research(webRun(), "claude", async () => {
    const raw = found([{ ...check, answer: "Markdown supports links.", sources: [verifiedUrl + "#relative-links", "https://docs.example.org/unregistered"] }],
      [{ ...source(verifiedUrl + "?utm_source=openai"), cited: false }, { ...source(verifiedUrl), cited: false },
        { ...source("https://docs.example.org/other"), cited: false }]);
    return { ...raw, text: "GitHub supports relative links.\n\n```json\n" + raw.text + "\n```\n\nCitations above." };
  });
  assert.deepEqual(visits, [verifiedUrl]);
  assert.equal(result.stats.searches, 1);
  assert.equal(result.stats.stop_reason, "decision_questions_answered");
  assert.deepEqual(result.stats.decision_checks[0].evidence, ["claude-W1"]);
  assert.equal(result.candidates.length, 2);
  assert.equal(result.candidates.find((row) => row.url === verifiedUrl).cited, false);
});

test("private research uses only the public question and preserves source grades", async () => {
  const inputs = [];
  const urls = [];
  const invoke = async (input) => {
    inputs.push(input);
    return found([{ ...check, answer: "Supported answer", sources: ["https://docs.example.org/checked"] }], [
        { url: "https://docs.example.org/checked", title: "First", cited: true, excerpt: null },
        { url: "https://docs.example.org/missing", title: "Second", cited: true, excerpt: "Quoted source" },
        { url: "https://blocked.example.org/data", title: "Blocked", cited: true, excerpt: "Excluded" }
      ]);
  };
  const research = createResearch({ read: async (url) => {
    urls.push(url);
    if (url.endsWith("missing")) throw new Error("cannot_read");
    return { url, text: "Fetched original" };
  } });
  const result = await research({
    controller: new AbortController(), brief: { publicQuestion: "Public question", question: "PRIVATE", criteria: "PRIVATE",
      materials: "PRIVATE", publicApproved: false, domains: { allowed_domains: ["docs.example.org"] } }
  }, "claude", invoke);
  assert.ok(inputs.every((input) => !JSON.stringify(input).includes("PRIVATE")));
  assert.equal(inputs.length, 1);
  assert.equal(result.memo, "");
  assert.deepEqual(result.evidence.map((item) => item.grade), ["app_verified", "provider_cited"]);
  assert.equal(urls.length, 2);
  assert.equal(sourceUrl("https://127.0.0.1/private"), null);
  assert.equal(sourceUrl("https://192.168.1.1/private"), null);
  assert.equal(sourceUrl("https://docs.example.org.attacker.invalid", { allowed_domains: ["docs.example.org"] }), null);
});

test("public cross review reads only registered candidates after the pair is provided", async () => {
  const reads = [];
  const collect = createEvidenceCollector(async (url, _policy, _signal, { sectionHeading }) => {
    reads.push(url);
    return { text: "Related alt text", url, section_heading: sectionHeading };
  });
  const target = { section_heading: "Images", required_phrases: ["related alt text"] };
  const run = {
    controller: new AbortController(), brief: { publicApproved: true, domains: {} },
    candidates: [{ id: "openai-W1", url: "https://docs.example.org/source", title: "source" }],
    claims: [{ id: "C1", type: "missing-evidence" }, { id: "C2", type: "factual", responses: ["openai", "claude"].map((participant) => ({ participant, disposition: "accepted" })) }],
    evidence: [], evidenceRequests: { openai: 0, claude: 0 },
    outputs: { cross_review: {
      openai: { next_checks: [{ ...target, kind: "evidence", claim_id: "C1", source_id: "openai-W1" },
        { ...target, kind: "evidence", claim_id: "C1", source_id: "https://example.org/unregistered" }, { ...target, kind: "evidence", claim_id: "C2", source_id: "openai-W1" }] },
      claude: { next_checks: [{ ...target, kind: "evidence", claim_id: "unknown", source_id: "openai-W1" },
        { ...target, kind: "evidence", claim_id: "C1", source_id: "openai-W1" }] }
    } }
  };
  await collect(run);
  assert.equal(reads.length, 1);
  assert.deepEqual(run.evidenceResponses.map((item) => item.reason ?? item.status), ["available", "source_unsupported", "claim_settled", "unknown_issue", "available"]);
  run.brief.publicApproved = false;
  run.evidence = [];
  await collect(run);
  assert.equal(reads.length, 1);
});

test("review evidence ignores a duplicate excerpt and requires the relevant text inside the requested heading", async () => {
  const url = "https://docs.example.org/formatting";
  const duplicate = "Contents: Links Images. Use descriptive text for links.";
  const html = "<main><h2>Links</h2><p>Use descriptive text for links.</p><h2>Images</h2><p>Use alt text in an issue.</p>" +
    "<h2>Lists</h2><p>Use labels for accessibility.</p></main>";
  const reads = [];
  const collect = createEvidenceCollector(async (_url, _policy, _signal, { sectionHeading, phrases }) => {
    reads.push(sectionHeading);
    if (sectionHeading === "Overview") return { url, section_heading: "Overview", text: duplicate.replace(" Links ", "  Links  ") };
    return { url, ...extractHtmlText(html, undefined, sectionHeading, phrases) };
  });
  const run = {
    controller: new AbortController(), brief: { publicApproved: true, domains: {} },
    candidates: [{ id: "W36", url }, { id: "S5", url: url + "?sa=X&ved=tracking" }],
    claims: [{ id: "O7", type: "missing-evidence" }],
    evidence: [{ id: "S5", url: url + "?sa=X&ved=tracking", text: duplicate, grade: "app_verified" }],
    evidenceRequests: { openai: 0, claude: 0 },
    outputs: { cross_review: {
      openai: { next_checks: [
        { kind: "evidence", claim_id: "O7", source_id: "W36" },
        { kind: "evidence", claim_id: "O7", source_id: "W36", section_heading: "Overview", required_phrases: ["descriptive text"] },
        { kind: "evidence", claim_id: "O7", source_id: "W36", section_heading: "Images", required_phrases: ["labels for accessibility"] },
        { kind: "evidence", claim_id: "O7", source_id: "W36", section_heading: "Image formats", required_phrases: ["use alt text"] },
        { kind: "evidence", claim_id: "O7", source_id: "S5", section_heading: "Images", required_phrases: ["alt text", "in an issue"] }
      ] },
      claude: { next_checks: [] }
    } }
  };
  await collect(run);
  assert.deepEqual(reads, ["Overview", "Images", "Image formats", "Images"]);
  assert.deepEqual(run.evidenceResponses.map(({ status, reason, evidence_id }) => [reason ?? status, evidence_id]), [
    ["section_required", undefined], ["already_in_evidence", "S5"], ["section_not_relevant", undefined], ["section_not_found", undefined],
    ["available", "S5-section-1"]
  ]);
  assert.deepEqual(run.evidence.map(({ id, text }) => [id, text]), [["S5", duplicate], ["S5-section-1", "Use alt text in an issue."]]);
});

test("combined domain lists filter hosted options and exclude blocked evidence locally", async () => {
  const reads = [];
  const read = (url) => { reads.push(url); return readFixture(url); };
  const research = createResearch({ read });
  const accepted = "https://docs.example.org/reference";
  const denied = "https://sub.ads.example.org/reference";
  const run = webRun({ publicApproved: true, question: "Compare document formats", domains: {
    allowed_domains: ["example.org", "docs.blocked.net"], blocked_domains: ["ads.example.org", "blocked.net"]
  } });
  const result = await research(run, "claude", async (input, schema, tools) => {
    assert.deepEqual(tools[0].config.filters, { allowed_domains: ["example.org"] });
    return found([{ ...check, answer: "Markdown supports links.", sources: [accepted, denied] }], [source(accepted), source(denied)]);
  });
  assert.deepEqual(reads, [accepted]);
  assert.deepEqual(result.candidates.map(({ url }) => url), [accepted]);
  assert.equal(result.memo, "");
  run.brief.domains = { allowed_domains: ["docs.blocked.net"], blocked_domains: ["blocked.net"] };
  const skipped = await research(run, "claude", () => assert.fail("A fully blocked list must skip hosted search"));
  assert.equal(skipped.stats.stop_reason, "domain_scope_empty");
});

test("a partial OpenAI stream emits only structured citations and retains no unfinished prose", async () => {
  const events = [
    { type: "response.output_text.annotation.added", annotation: { type: "url_citation", url: "https://example.org/first", title: "First" } },
    { type: "response.output_text.delta", delta: "https://example.org/free-form" }
  ];
  const config = createApiModels({ OPENAI_API_KEY: "fake", ANTHROPIC_API_KEY: "fake" }, async () =>
    new Response(events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""),
      { headers: { "content-type": "text/event-stream" } }));
  const sources = [];
  const result = await config.adapters.openai.run({ model: config.models.openai, stage: "research", instructions: "research",
    input: "question", max_output_tokens: 100, tools: [{ name: "web_search", config: { limit: 5 } }] },
  { onSources: (items) => sources.push(...items) });
  assert.equal(result.outcome, "incomplete");
  assert.equal(result.text, null);
  assert.deepEqual(sources.map((item) => item.url), ["https://example.org/first"]);
});

test("a closed citation starts reading while the model stream is still open", async () => {
  const reads = [];
  const research = createResearch({ read: async (url) => { reads.push(url); return { url, text: "Original" }; } });
  const result = await research({ controller: new AbortController(), brief: { publicQuestion: "Question", domains: {} } }, "openai",
    async (_input, _schema, _tools, _signal, onSources) => {
      onSources([{ url: "https://example.org/search-result", title: "A result", cited: false }]);
      onSources([{ url: "https://example.org/citation", title: "A cited result", cited: true }]);
      await Promise.resolve();
      assert.deepEqual(reads, ["https://example.org/citation"]);
      return { outcome: "incomplete", usage: null, sources: [] };
    });
  assert.equal(result.evidence[0].grade, "app_verified");
  assert.equal(result.candidates.length, 2);
  assert.equal(result.stats.stop_reason, "assessment_unavailable");
  assert.equal(result.stats.stop_detail, "incomplete");
  assert.equal(result.stats.decision_checks, null);
});

test("a malformed web assessment keeps evidence and does not schedule a follow-up search", async () => {
  let calls = 0;
  const result = await createResearch({ read: readFixture })(webRun(), "openai", async () => {
    calls++;
    return { ...found([], [source(verifiedUrl)]), text: "Search complete, assessment missing." };
  });
  assert.equal(calls, 1);
  assert.equal(result.evidence.length, 1);
  assert.equal(result.stats.stop_reason, "assessment_unavailable");
  assert.equal(result.stats.stop_detail, "invalid_assessment");
});

test("Claude distinguishes HTTP success with a search tool error from an evidence assessment", async () => {
  let payload;
  const model = "claude-fable-5-2";
  const { adapters } = createApiModels({ OPENAI_API_KEY: "fake", ANTHROPIC_API_KEY: "fake" }, async (_url, options) => {
    payload = JSON.parse(options.body);
    return Response.json({ model, stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 25, server_tool_use: { web_search_requests: 1 } },
      content: [{ type: "web_search_tool_result", content: { type: "web_search_tool_result_error", error_code: "too_many_requests" } },
        { type: "text", text: JSON.stringify({ checks: [], memo: "" }) }] });
  });
  const research = createResearch({ read: readFixture });
  const result = await research(webRun({ domains: { allowed_domains: ["docs.example.org"] } }), "claude", (input, schema, tools) =>
    adapters.claude.run({ model, stage: "research", instructions: "review", input: JSON.stringify(input), schema, tools, max_output_tokens: 6000 }));
  assert.deepEqual(payload.tools, [{ type: "web_search_20260209", allowed_callers: ["direct"], name: "web_search", max_uses: 1,
    allowed_domains: ["docs.example.org"] }]);
  assert.equal(payload.output_config.effort, "low");
  assert.equal(result.stats.stop_reason, "provider_search_failed");
  assert.equal(result.stats.stop_detail, "too_many_requests");
  assert.equal(result.stats.searches, 1);
});

test("Claude records refusal and its reported usage separately from truncation", async () => {
  const model = "claude-opus-5-5";
  const { adapters } = createApiModels({ OPENAI_API_KEY: "fake", ANTHROPIC_API_KEY: "fake" }, async () =>
    Response.json({ model, stop_reason: "refusal", usage: { input_tokens: 20, output_tokens: 5 },
      content: [{ type: "text", text: "Unable to comply." }] }));
  const result = await adapters.claude.run({ model, stage: "initial", instructions: "review", input: "Test question",
    max_output_tokens: 3200 });
  assert.equal(result.outcome, "refused");
  assert.equal(result.text, null);
  assert.equal(result.usage.output_tokens, 5);
});

test("Claude's search-use limit preserves a supported completed assessment", async () => {
  const model = "claude-opus-5-5";
  const completed = found([{ ...check, answer: "Markdown supports links.", sources: [verifiedUrl] }]);
  const { adapters } = createApiModels({ OPENAI_API_KEY: "fake", ANTHROPIC_API_KEY: "fake" }, async () =>
    Response.json({ model, stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 50, server_tool_use: { web_search_requests: 1 } },
      content: [{ type: "web_search_tool_result", content: [{ url: verifiedUrl, title: "Evidence" }] },
        { type: "web_search_tool_result", content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" } },
        { type: "text", text: completed.text }] }));
  const result = await createResearch({ read: readFixture })(webRun(), "claude", (input, schema, tools) => adapters.claude.run({
    model, stage: "research", instructions: "review", input: JSON.stringify(input), schema, tools, max_output_tokens: 6000
  }));
  assert.equal(result.stats.stop_reason, "decision_questions_answered");
  assert.equal(result.stats.searches, 1);
  assert.equal(result.evidence[0].url, verifiedUrl);
});

test("Claude keeps cumulative usage when a streamed response reaches the output limit", async () => {
  const model = "claude-opus-5-5";
  const events = [
    { type: "message_start", message: { model, usage: { input_tokens: 100, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "unfinished" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: {}, usage: { output_tokens: 8, server_tool_use: { web_search_requests: 1 } } },
    { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 20 } },
    { type: "message_stop" }
  ];
  const { adapters } = createApiModels({ OPENAI_API_KEY: "fake", ANTHROPIC_API_KEY: "fake" }, async () =>
    new Response(events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""), { headers: { "content-type": "text/event-stream" } }));
  const response = await adapters.claude.run({ model, stage: "research", instructions: "review", input: "Test question", max_output_tokens: 6000,
    tools: [{ name: "web_search", config: { limit: 1 } }] });
  assert.equal(response.outcome, "output_limit");
  assert.equal(response.text, null);
  assert.deepEqual(response.usage, { input_tokens: 100, output_tokens: 20, web_search_requests: 1 });
});

test("Git evidence uses the approved commit instead of the mutable worktree", async () => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "dc-snapshot-test-"));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  try {
    git("init", "-q");
    await writeFile(join(root, "criteria.txt"), "committed evidence");
    git("add", "criteria.txt");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
    const revision = git("rev-parse", "HEAD");
    await writeFile(join(root, "criteria.txt"), "updated worktree");
    const evidence = await loadSnapshot({ root, revision, paths: ["criteria.txt"] });
    assert.equal(evidence[0].text, "committed evidence");
    await assert.rejects(loadSnapshot({ root, revision, paths: ["../criteria.txt"] }), /snapshot_invalid/);
  } finally {
    assert.equal(dirname(await realpath(root)), temp);
    await rm(root, { recursive: true, force: true });
  }
});

test("GitHub throttling stays separate from model work and observes retry-after", async () => {
  let clock = 1_000;
  let calls = 0;
  const api = createGitHubApi("fake", async () => {
    calls++;
    if (calls === 1) return new Response("", { status: 429, headers: { "retry-after": "2" } });
    return Response.json({ private: true });
  }, () => clock);
  await assert.rejects(api("GET", "repos/example/ledger"), /github_request_failed/);
  await assert.rejects(api("GET", "repos/example/ledger"), /github_backoff/);
  assert.equal(calls, 1);
  clock += 2100;
  assert.deepEqual(await api("GET", "repos/example/ledger"), { private: true });
});

test("archive retry recovers the issue created before a lost response", async () => {
  const repo = "example/ledger";
  const run = { id: "12345678-1234-1234-1234-123456789abc", brief: { ledgerRepo: repo, ledgerMode: "metadata_only" }, attempts: [] };
  let issues = 0;
  let issue;
  const archive = createRunArchive({ repo, models: { openai: "o", claude: "c" }, api: async (method, path, payload) => {
    if (path === "repos/" + repo) return { full_name: repo, has_issues: true };
    if (method === "POST" && path.endsWith("/issues")) {
      issues++;
      issue = { ...payload, number: 1 };
      throw new Error("lost_response");
    }
    if (method === "GET" && path.endsWith("/issues")) return [issue];
    if (method === "GET" && path.endsWith("/issues/1")) return issue;
    throw new Error("unexpected_endpoint");
  } });
  await assert.rejects(archive(run), /lost_response/);
  await archive(run);
  assert.equal(issues, 1);
  assert.match(run.recordUrl, /\/issues\/1$/);
});
