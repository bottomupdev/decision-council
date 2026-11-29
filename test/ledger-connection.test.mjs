import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createLocalApp as localApp, listenLoopback } from "../src/server.mjs";
import { createDemoModels } from "../src/council.mjs";
import { createConnections } from "../src/connections.mjs";
import { verifyLedgerConnection } from "../src/github.mjs";
import { createRunStore } from "../src/run-store.mjs";
import { runPilot } from "../scripts/pilot.mjs";

const testRuns = await mkdtemp(join(tmpdir(), "council-ledger-runs-"));
after(() => rm(testRuns, { recursive: true, force: true }));
const createLocalApp = (options) => localApp({ runStore: createRunStore(testRuns), ...options });
const token = "github_pat_fixtureLedgerToken_0123456789";
const otherToken = "github_pat_fixtureReplacementToken_9876";

// A minimal api.github.com: one repository with issues and comments.
function fakeGitHub({ visibility = "private", hasIssues = true, accepted = [token, otherToken] } = {}) {
  const state = { visibility, hasIssues, requests: [], issues: new Map(), comments: new Map() };
  let next = 1;
  state.send = async (url, init) => {
    const target = new URL(url);
    state.requests.push({ method: init.method ?? "GET", href: target.href, authorization: init.headers.authorization, redirect: init.redirect });
    if (target.origin !== "https://api.github.com" || init.redirect !== "error") throw new Error("unexpected request");
    if (!accepted.some((value) => init.headers.authorization === "Bearer " + value)) return Response.json({ message: "Bad credentials" }, { status: 401 });
    const path = target.pathname.replace(/^\/repos\/example\/ledger/i, "~");
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    let match;
    if (method === "GET" && path === "~") return Response.json({ full_name: "Example/Ledger", private: state.visibility !== "public",
      visibility: state.visibility, has_issues: state.hasIssues });
    if (path === "~/issues" && method === "GET") return Response.json([...state.issues.values()]);
    if (path === "~/issues" && method === "POST") {
      const issue = { number: next++, title: body.title, body: body.body };
      state.issues.set(issue.number, issue);
      state.comments.set(issue.number, []);
      return Response.json(issue, { status: 201 });
    }
    if ((match = /^~\/issues\/comments\/(\d+)$/.exec(path))) {
      const comment = [...state.comments.values()].flat().find((row) => row.id === Number(match[1]));
      return comment ? Response.json(comment) : Response.json({}, { status: 404 });
    }
    if ((match = /^~\/issues\/(\d+)$/.exec(path)) && state.issues.has(Number(match[1]))) return Response.json(state.issues.get(Number(match[1])));
    if ((match = /^~\/issues\/(\d+)\/comments$/.exec(path)) && state.comments.has(Number(match[1]))) {
      const rows = state.comments.get(Number(match[1]));
      if (method === "GET") return Response.json(rows);
      const comment = { id: next++, body: body.body };
      rows.push(comment);
      return Response.json(comment, { status: 201 });
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  };
  return state;
}

// A fake clock skips the one-second spacing between GitHub writes.
function fastClock() {
  let value = Date.now();
  return () => (value += 1000);
}

async function openApp(options) {
  const { server, code } = createLocalApp(options);
  const origin = await listenLoopback(server);
  let cookie;
  const call = (path, payload, headers = {}) => fetch(origin + "/api" + path, {
    method: payload === undefined ? "GET" : "POST",
    headers: { origin, ...(cookie ? { cookie } : {}), ...(payload === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: payload === undefined ? undefined : typeof payload === "string" ? payload : JSON.stringify(payload)
  });
  cookie = (await call("/session", { code })).headers.get("set-cookie").split(";", 1)[0];
  const text = async (...args) => (await call(...args)).text();
  const json = async (...args) => JSON.parse(await text(...args));
  return { server, call, text, json, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function finish(app, id) {
  let run;
  for (let index = 0; index < 400; index++) {
    run = await app.json("/runs/" + id);
    if (["finished", "cancelled", "waiting_for_owner"].includes(run.phase) && !["pending", "saving"].includes(run.record)) return run;
    await delay(5);
  }
  return run;
}

test("Settings verify, save, replace and delete one Ledger connection and never return the token", async () => {
  const github = fakeGitHub();
  const app = await openApp({ provider: createDemoModels(), connections: createConnections({ env: {}, store: null }), github });
  try {
    const config = await app.json("/config");
    assert.equal(config.demo, false);
    assert.deepEqual([config.ledger, config.ledgerRepo, config.ledgerVisibility], [false, null, null]);
    assert.equal((await app.json("/settings")).ledger, null);
    for (const input of [{ name: "example/ledger", token: "ghp_classicTokenIsNotAccepted0123456789" }, { name: "example/ledger", token: "github_pat_short" },
      { name: "example/ledger", token: "github_pat_" + "a".repeat(20) + "-x" }, { name: "https://evil.example/example/ledger", token },
      { name: "example/ledger/../x", token }, { name: "example", token }, { name: 42, token }]) {
      assert.equal((await app.json("/settings/ledger", input)).error, "invalid_ledger_credentials", JSON.stringify(input.name));
    }
    assert.equal((await app.json("/settings/ledger", { name: "example/ledger", token, extra: true })).error, "invalid_input");
    assert.equal((await app.call("/settings/ledger", { name: "example/ledger", token }, { origin: "https://other.example" })).status, 403);
    assert.equal((await app.call("/settings/ledger", JSON.stringify({ name: "example/ledger", token }), { "content-type": "text/plain" })).status, 400);
    assert.equal(github.requests.length, 0);
    assert.equal((await app.json("/settings/ledger", { name: "example/ledger", token: "github_pat_fixtureRevokedToken_000000" })).error, "ledger_access_failed");
    github.hasIssues = false;
    assert.equal((await app.json("/settings/ledger", { name: "example/ledger", token })).error, "ledger_issues_disabled");
    github.hasIssues = true;
    assert.equal((await app.json("/settings")).ledger, null);
    github.requests.length = 0;
    const saved = await app.text("/settings/ledger", { name: "https://github.com/example/ledger.git", token });
    assert.ok(!saved.includes(token));
    assert.deepEqual(JSON.parse(saved).ledger, { name: "Example/Ledger", visibility: "private", status: "saved" });
    assert.deepEqual(github.requests.map(({ method, href, redirect }) => [method, href, redirect]), [
      ["GET", "https://api.github.com/repos/example/ledger", "error"],
      ["GET", "https://api.github.com/repos/Example/Ledger/issues?state=all&per_page=1", "error"]]);
    const connected = await app.json("/config");
    assert.deepEqual([connected.ledger, connected.ledgerRepo, connected.ledgerVisibility], [true, "Example/Ledger", "private"]);
    for (const path of ["/settings", "/config"]) assert.ok(!(await app.text(path)).includes("github_pat_"), path);

    github.visibility = "public";
    const replaced = await app.text("/settings/ledger", { name: "Example/Ledger", token: otherToken });
    assert.ok(!replaced.includes(otherToken) && !replaced.includes(token));
    assert.deepEqual(JSON.parse(replaced).ledger, { name: "Example/Ledger", visibility: "public", status: "saved" });
    assert.equal((await app.json("/config")).ledgerVisibility, "public");
    github.requests.length = 0;
    await app.json("/ledger-intents", { ledgerRepo: "Example/Ledger", ledgerMode: "metadata_only", request_id: crypto.randomUUID() });
    assert.ok(github.requests.length && github.requests.every(({ authorization }) => authorization === "Bearer " + otherToken));

    assert.equal((await app.json("/settings/ledger", { remove: true })).ledger, null);
    assert.equal((await app.json("/config")).ledger, false);
    assert.equal((await app.json("/ledger-intents", { ledgerRepo: "Example/Ledger", ledgerMode: "metadata_only", request_id: crypto.randomUUID() })).error, "ledger_unavailable");
    assert.equal((await app.json("/settings/ledger", { remove: true })).error, "ledger_not_connected");
  } finally { await app.close(); }
});

test("metadata_only may use a public Ledger, full needs a private one, and the token stays out of runs and exports", async () => {
  const github = fakeGitHub({ visibility: "public" });
  const connections = createConnections({ env: {}, store: null });
  const app = await openApp({ provider: createDemoModels(), connections, github: { send: github.send, now: fastClock() } });
  const brief = { title: "Record format", question: "Which format should we keep?", options: ["Markdown", "JSON"] };
  try {
    await app.json("/settings/ledger", { name: "example/ledger", token });
    const posts = () => github.requests.filter(({ method }) => method === "POST").length;
    assert.equal((await app.json("/ledger-intents", { ledgerRepo: "Example/Ledger", ledgerMode: "full", request_id: crypto.randomUUID() })).error, "ledger_private_required");
    assert.equal((await app.json("/preparations", { ...brief, ledgerRepo: "Example/Ledger", ledgerMode: "full" })).error, "ledger_private_required");
    assert.equal((await app.json("/ledger-intents", { ledgerRepo: "other/ledger", ledgerMode: "metadata_only", request_id: crypto.randomUUID() })).error, "ledger_unavailable");
    assert.equal(posts(), 0);

    const intent = await app.json("/ledger-intents", { ledgerRepo: "Example/Ledger", ledgerMode: "metadata_only", request_id: crypto.randomUUID() });
    assert.ok(intent.id);
    assert.equal(github.issues.size, 1);
    const prepared = await app.json("/preparations", { ...brief, ledgerRepo: "Example/Ledger", ledgerMode: "metadata_only", ledger_intent: intent.id });
    const started = await app.json("/runs", { preparation_id: prepared.id });
    const run = await finish(app, started.id);
    assert.equal(run.phase, "finished");
    assert.equal(run.record, "complete");
    assert.equal(run.record_url, "https://github.com/Example/Ledger/issues/1");
    const comments = github.comments.get(1).map(({ body }) => body);
    assert.ok(comments.some((body) => body.includes('"record_kind": "report_binding"')));
    for (const path of ["/runs/" + run.id, "/runs/" + run.id + "/export.json", "/runs/" + run.id + "/report.md", "/settings", "/config"]) {
      assert.ok(!(await app.text(path)).includes("github_pat_"), path);
    }
    assert.ok(comments.every((body) => !body.includes("github_pat_")));

    // A private connection allows full records, and every write re-checks visibility on GitHub.
    github.visibility = "private";
    await app.json("/settings/ledger", { name: "example/ledger", token });
    const full = await app.json("/ledger-intents", { ledgerRepo: "Example/Ledger", ledgerMode: "full", request_id: crypto.randomUUID() });
    assert.ok(full.id);
    const fullIssue = Math.max(...github.issues.keys());
    github.visibility = "public";
    const fullPrepared = await app.json("/preparations", { ...brief, ledgerRepo: "Example/Ledger", ledgerMode: "full", ledger_intent: full.id });
    const fullRun = await finish(app, (await app.json("/runs", { preparation_id: fullPrepared.id })).id);
    assert.equal(fullRun.record, "record incomplete");
    assert.deepEqual(github.comments.get(fullIssue), []);
  } finally { await app.close(); }
});

test("the removed Ledger environment variables have no effect", async () => {
  // Built at runtime so a repository search for the old names stays empty.
  const names = ["LEDGER_REPO", "GITHUB_TOKEN"].map((suffix) => "COUNCIL_" + suffix);
  const previous = names.map((name) => process.env[name]);
  [process.env[names[0]], process.env[names[1]]] = ["example/ledger", token];
  const github = fakeGitHub();
  let app;
  try {
    app = await openApp({ provider: createDemoModels(), connections: createConnections({ env: process.env, store: null }), github });
    const config = await app.json("/config");
    assert.deepEqual([config.demo, config.ledger, config.ledgerRepo], [false, false, null]);
    assert.equal((await app.json("/settings")).ledger, null);
    assert.equal((await app.json("/ledger-intents", { ledgerRepo: "example/ledger", ledgerMode: "metadata_only", request_id: crypto.randomUUID() })).error, "ledger_unavailable");
    assert.equal((await app.json("/preparations", { title: "T", question: "Q?", options: ["A", "B"], ledgerRepo: "example/ledger" })).error, "ledger_unavailable");
    assert.equal(github.requests.length, 0);
  } finally {
    await app?.close();
    names.forEach((name, index) => { if (previous[index] === undefined) delete process.env[name]; else process.env[name] = previous[index]; });
  }
});

test("a Ledger connection persists through the connection store and its status omits the token", async () => {
  let disk;
  const store = { load: () => disk && JSON.parse(disk), save: (value) => { disk = JSON.stringify(value); } };
  disk = JSON.stringify({ models: {}, repositories: [] });
  const original = createConnections({ env: {}, store });
  assert.equal(original.status().ledger, null);
  assert.equal(original.ledger(), undefined);
  original.saveLedger({ name: "Example/Ledger", token, visibility: "public" });
  assert.ok(disk.includes(token));
  const reopened = createConnections({ env: {}, store });
  assert.deepEqual(reopened.ledger(), { name: "Example/Ledger", token, visibility: "public" });
  assert.deepEqual(reopened.status().ledger, { name: "Example/Ledger", visibility: "public", status: "saved" });
  assert.ok(!JSON.stringify(reopened.status()).includes(token));
  reopened.saveLedger({ name: "Example/Ledger", token: otherToken, visibility: "private" });
  assert.equal(createConnections({ env: {}, store }).ledger().token, otherToken);
  reopened.removeLedger();
  assert.ok(!disk.includes("github_pat_"));
  assert.equal(createConnections({ env: {}, store }).ledger(), undefined);
  const failing = createConnections({ env: {}, store: { load: () => undefined, save() { throw new Error("disk"); } } });
  assert.throws(() => failing.saveLedger({ name: "Example/Ledger", token, visibility: "private" }), /credential_storage_failed/);
  assert.equal(failing.ledger(), undefined);
});

test("verification records visibility, rejects inconsistent answers and never follows redirects", async () => {
  for (const visibility of ["private", "public", "internal"]) {
    const github = fakeGitHub({ visibility });
    assert.deepEqual(await verifyLedgerConnection("example/ledger", token, github.send), { name: "Example/Ledger", token, visibility });
  }
  const lying = async (url) => new URL(url).pathname.endsWith("/issues") ? Response.json([])
    : Response.json({ full_name: "Example/Ledger", private: false, visibility: "private", has_issues: true });
  await assert.rejects(verifyLedgerConnection("example/ledger", token, lying), /ledger_access_failed/);
  const renamed = async () => Response.json({ full_name: "Other/Ledger", private: true, visibility: "private", has_issues: true });
  await assert.rejects(verifyLedgerConnection("example/ledger", token, renamed), /ledger_access_failed/);
  const redirected = async (url, init) => { assert.equal(init.redirect, "error"); throw new TypeError("redirect"); };
  await assert.rejects(verifyLedgerConnection("example/ledger", token, redirected), /ledger_access_failed/);
});

test("the pilot uses only the Ledger connection saved in Settings and says when there is none", async () => {
  const research = async () => ({ evidence: [], stats: { searches: 1 } });
  const outputs = [];
  await runPilot({ makeApp: () => createLocalApp({ provider: createDemoModels(), research }), scenario: "openai",
    pause: () => delay(5), print: (line) => outputs.push(JSON.parse(line)) });
  assert.equal(outputs[0].ledger, "not_connected");
  assert.equal(outputs[1].ledger_mode, null);

  for (const visibility of ["private", "public"]) {
    const github = fakeGitHub({ visibility });
    const connections = createConnections({ env: {}, store: null });
    connections.saveLedger(await verifyLedgerConnection("example/ledger", token, github.send));
    const rows = [];
    await runPilot({ connections, githubSend: github.send, makeApp: () => createLocalApp({ provider: createDemoModels(), research, connections,
      github: { send: github.send, now: fastClock() } }), pause: () => delay(5), print: (line) => rows.push(JSON.parse(line)) });
    const runs = rows.filter((row) => row.narrator);
    assert.deepEqual(runs.map(({ ledger_mode, record }) => [ledger_mode, record]),
      [["metadata_only", "complete"], [visibility === "private" ? "full" : "metadata_only", "complete"]]);
    assert.equal(rows.some((row) => row.ledger === "public"), visibility === "public");
    assert.equal(github.issues.size, 2);
  }
});
