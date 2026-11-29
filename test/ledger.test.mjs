import assert from "node:assert/strict";
import { test } from "node:test";
import { bindReport, createLedger } from "../src/ledger.mjs";
import { reassemble, renderFullRecord } from "../src/ledger-record.mjs";
import { createRunArchive } from "../src/github.mjs";

const repo = "example/ledger";
const runId = "12345678-1234-1234-1234-123456789abc";
const repoPath = "repos/" + repo;
const issuePath = repoPath + "/issues/1";
const alternateRun = "23456789-1234-1234-1234-123456789abc";

function fakeGitHub() {
  let visibility = "private";
  let issue;
  let mismatch = false;
  const comments = [];
  const writes = [];
  async function api(method, path, payload) {
    if (method === "POST") writes.push({ path, payload });
    if (path === repoPath) return { full_name: repo, visibility, private: visibility !== "public", has_issues: true };
    if (path === repoPath + "/issues" && method === "POST") {
      issue = { number: 1, ...payload };
      return issue;
    }
    if (path === issuePath) return issue;
    if (path === issuePath + "/comments" && method === "GET") return [...comments];
    if (path === issuePath + "/comments" && method === "POST") {
      const comment = { id: comments.length + 1, body: mismatch ? payload.body + "changed" : payload.body };
      comments.push(comment);
      return comment;
    }
    if (path.startsWith(repoPath + "/issues/comments/")) return comments[Number(path.split("/").at(-1)) - 1];
    throw new Error("Unexpected request " + path);
  }
  return {
    api, writes, comments,
    setVisibility: (next) => { visibility = next; },
    mismatchReadBack: () => { mismatch = true; }
  };
}

function originals(id = runId) {
  return {
    meta: { storage_mode: "full", run_id: id },
    artifacts: [
      { role: "openai", label: "initial", kind: "original", text: "월요일 오전 🗓️\n".repeat(250) },
      { role: "claude", label: "initial", kind: "original", text: String.fromCharCode(96).repeat(5) + "\n<img src=x> 인용문" },
      { role: "app", label: "report", kind: "original", text: "결과 대기 중" }
    ]
  };
}

test("full records split by UTF-8 bytes, round trip Korean and detect alteration", () => {
  const record = originals();
  const parts = renderFullRecord(record, { limit: 1024 });
  assert.ok(parts.length > 1);
  assert.ok(parts.every((part) => Buffer.byteLength(part) <= 1024));
  assert.deepEqual(reassemble(parts), record);
  assert.throws(() => reassemble(parts.slice(1)), /order or completeness/);
  assert.throws(() => reassemble(parts.map((part) => part.replace("월요일", "금요일"))), /sha256 mismatch/);
});

test("full checks private visibility before creation and before a later write", async () => {
  const gh = fakeGitHub();
  const ledger = createLedger(gh);
  gh.setVisibility("public");
  await assert.rejects(ledger.create({ repo, runId, mode: "full" }), /private repository/);
  gh.setVisibility("private");
  assert.deepEqual(await ledger.create({ repo, runId, mode: "full" }), { issue: 1, verified: true });
  gh.setVisibility("internal");
  await assert.rejects(ledger.archiveFull({ repo, runId, issue: 1, bodies: renderFullRecord(originals()) }), /private repository/);
  assert.equal(gh.writes.length, 1);
});

test("full archive resumes exact prior parts, verifies read-back and never duplicates a replay", async () => {
  const gh = fakeGitHub();
  const ledger = createLedger(gh);
  await ledger.create({ repo, runId, mode: "full" });
  const bodies = renderFullRecord(originals(), { limit: 1024 });
  await assert.rejects(ledger.archiveFull({ repo, runId, issue: 1, bodies: renderFullRecord(originals(alternateRun)) }), /different run/);
  await gh.api("POST", issuePath + "/comments", { body: bodies[0] });
  assert.equal((await ledger.archiveFull({ repo, runId, issue: 1, bodies })).posted, bodies.length - 1);
  assert.deepEqual(gh.comments.map((comment) => comment.body), bodies);
  assert.equal((await ledger.archiveFull({ repo, runId, issue: 1, bodies })).posted, 0);
  gh.mismatchReadBack();
  const changed = originals();
  changed.artifacts[0].text = "다른 보고서";
  await assert.rejects(ledger.archiveFull({ repo, runId, issue: 1, bodies: renderFullRecord(changed) }), /read-back/);
});

test("a default Ledger accepts only allowlisted metadata and uses a report binding", async () => {
  const gh = fakeGitHub();
  const ledger = createLedger({ ...gh, allowedModels: { claude: ["model-sample"] } });
  gh.setVisibility("public");
  await ledger.create({ repo, runId });
  const input = { repo, runId, issue: 1 };
  const record = {
    record_kind: "execution", run_id: runId, provider: "claude", side: "claude", role: "reviewer2", stage: "initial", round: 0, attempt: 1,
    requested_model: "model-sample", served_model: "DO-NOT-STORE", outcome: "completed", usage: null,
    finished_at: "2026-11-26T00:00:00Z"
  };
  await assert.rejects(ledger.appendMetadata({ ...input, record: { ...record, source_url: "secret" } }));
  assert.equal((await ledger.appendMetadata({ ...input, record })).posted, 1);
  assert.equal((await ledger.appendMetadata({ ...input, record })).posted, 0);
  assert.match(gh.comments[0].body, /"served_model": "not_allowlisted"/);
  assert.doesNotMatch(gh.comments[0].body, /DO-NOT-STORE|secret/);
  const report = { runId, reportVersion: "r1", reportDigest: "a".repeat(64), key: Buffer.alloc(32, 11) };
  const commitment = bindReport(report);
  assert.notEqual(bindReport({ ...report, reportDigest: "b".repeat(64) }), commitment);
  await ledger.appendMetadata({ ...input, record: { record_kind: "report_binding", run_id: runId, report_version: "r1", commitment } });
  assert.ok(gh.comments[1].body.includes(commitment));
  assert.ok(!gh.comments[1].body.includes(report.reportDigest));
});

test("Ledger numbers attempts by role when two reviewers share one provider and model", async () => {
  const gh = fakeGitHub();
  const model = "gpt-6.2-sol";
  const call = (role, side, stage = "initial") => ({ role, side, stage, provider: "openai", round: 0,
    requested_model: model, served_model: model, outcome: "completed", usage: null, finished_at: "2026-11-26T00:00:00Z" });
  const archive = createRunArchive({ ...gh, repo, models: { openai: model, claude: "unused" } });
  const run = { id: runId, brief: { ledgerRepo: repo, ledgerMode: "metadata_only" },
    preparation: { attempts: [call("formatter", null, "selecting_files")], repository: { name: "private-source" } },
    attempts: [{ ...call("reviewer1", "openai"), outcome: "timeout" }, call("reviewer2", "claude"), call("reviewer1", "openai")] };
  await archive(run);
  await archive(run);
  const rows = gh.comments.map(({ body }) => JSON.parse(body.split("```json\n")[1].split("\n```")[0]));
  assert.deepEqual(rows.map(({ role, side, attempt, provider, schema_version }) => [role, side, attempt, provider, schema_version]), [
    ["formatter", null, 1, "openai", 2], ["reviewer1", "openai", 1, "openai", 2],
    ["reviewer2", "claude", 1, "openai", 2], ["reviewer1", "openai", 2, "openai", 2]
  ]);
  assert.ok(gh.comments.every(({ body }) => !body.includes("private-source")));
});

test("metadata binds each report version and restarts attempt numbering for a revision", async () => {
  const gh = fakeGitHub();
  const model = "test-model";
  const archive = createRunArchive({ ...gh, repo, models: { openai: model, claude: model } });
  const key = Buffer.alloc(32, 9);
  const report = (n) => ({ body: { version: "r" + n }, digest: String(n).repeat(64) });
  const call = (v) => ({ role: "narrator", side: "openai", provider: "openai", stage: "narrating", round: 1,
    report_version: v, requested_model: model, served_model: model, outcome: "completed", usage: null, finished_at: "2026-11-26T00:00:00Z" });
  const run = { id: runId, brief: { ledgerRepo: repo, ledgerMode: "metadata_only" }, attempts: [call(1), call(1), call(2)],
    recordKey: key, reportRevisions: [{ report: report(1) }], report: report(2), roundsStopReason: "settled", outcome: "owner no response" };
  await archive(run);
  const records = gh.comments.map(({ body }) => JSON.parse(body.split("\n").slice(3,-2).join("\n")));
  assert.deepEqual(records.filter((r) => r.record_kind === "execution").map((r) => [r.report_version,r.attempt]), [[1,1],[1,2],[2,1]]);
  for (const i of [1,2]) assert.equal(records.find((r) => r.report_version === "r" + i).commitment,
    bindReport({ runId, reportVersion: "r" + i, reportDigest: report(i).digest, key }));
  assert.equal(records.at(-1).outcome, "owner no response");
});
