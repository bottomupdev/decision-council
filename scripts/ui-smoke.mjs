import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";
import { createDemoModels } from "../src/council.mjs";
import { createConnections } from "../src/connections.mjs";
import { createLocalApp, listenLoopback } from "../src/server.mjs";

// Script the reviewers only. Exercise the actual local app, UI and downloads.
const { adapters } = createDemoModels();
for (const [side, adapter] of Object.entries(adapters)) {
  adapters[side] = { async run(request, ...args) {
    const result = await adapter.run(request, ...args);
    const input = JSON.parse(request.input);
    const value = JSON.parse(result.text);
    if (request.stage === "initial") value.claims[0].type = "missing-evidence";
    if (request.stage === "cross_review") {
      if (input.round === 1) {
        value.next_checks.push({ kind: "owner_question", claim_id: "O1", question: "참석 인원은 몇 명입니까?" });
      } else {
        value.new_claims.push({ type: side === "openai" ? "missing-evidence" : "factual",
          claim: side === "openai" ? "확정 일정 자료가 필요합니다." : "예약 요청을 작성합니다.",
          evidence: "예약 기록", evidence_ids: [] });
        for (const row of value.dispositions) Object.assign(row, { evidence_ids: ["A2"], gap_answer_ids: ["A2"] });
      }
    }
    if ((request.stage === "cross_review" && input.round === 2) || request.stage === "confirming") {
      const position = value.position ?? value;
      position.established_facts = [{ text: "참석 인원 78명", evidence_ids: ["A2"] }];
      position.open_premises = [{ text: "해당 날짜에 대관 가능", otherwise_option_id: "P2" }];
      position.implementation_actions = ["예약 확인서 수령"];
    }
    if (request.stage === "confirming") value.condition_responses =
      input.opposing_conditions.map(({ id }) => ({ condition_id: id, response: "accept" }));
    return { ...result, text: JSON.stringify(value) };
  } };
}
const app = createLocalApp({ initialMode: "demo", provider: null, adapters,
  connections: createConnections({ env: {}, store: null }), runStore: { status: () => ({ enabled: false }), save() {} } });
const browser = await chromium.launch({ channel: "chrome" });
let liveApp;
try {
  const origin = await listenLoopback(app.server);
  const page = await browser.newPage();
  await page.goto(origin);
  await page.fill("#code", app.code);
  await page.click("#sign-in button");
  await page.click("#input-mode");
  await page.fill("#title", "행사장 대관");
  await page.fill("#question", "어느 장소를 예약할까?");
  await page.fill("#options", "큰 강의실\n다른 행사장");
  await page.fill("#materials", "대관 기준을 검토한다.");
  await page.selectOption("#max-rounds", "2");
  await page.click("#prepare");
  await page.waitForSelector("#preview");
  await page.click("#start");
  const questions = page.locator("#owner-questions textarea");
  await questions.nth(1).waitFor();
  await questions.first().fill("78명");
  await page.getByRole("button", { name: /입력한 답으로 계속/ }).click();
  await page.waitForSelector("#download-md:visible");
  const report = await page.locator("#report-text").innerText();
  for (const term of ["이 전제가 틀리면", "참석 인원 78명", "예약 확인서 수령", "근거로 해소됨"]) assert.ok(report.includes(term), term);
  const issues = page.getByRole("heading", { name: "합의하지 못한 점", exact: true, level: 4 });
  const waiting = page.getByRole("heading", { name: "양쪽 모두 아직 답하지 않음", exact: true, level: 5 });
  const directClaimIds = (heading) => heading.evaluate((element) => {
    const ids = [];
    for (let p = element.nextElementSibling; p?.tagName === "P"; p = p.nextElementSibling) {
      const match = /^(\w+-\d+) · /.exec(p.textContent);
      if (match) ids.push(match[1]);
    }
    return ids;
  });
  assert.deepEqual(await directClaimIds(issues), ["OR2-1"]);
  assert.deepEqual(await directClaimIds(waiting), ["CR2-1"]);
  assert.match(await page.locator("#run-claims").textContent(), /근거로 해소됨/);
  async function download(selector) {
    const [file] = await Promise.all([page.waitForEvent("download"), page.click(selector)]);
    return readFile(await file.path(), "utf8");
  }
  const markdown = await download("#download-md");
  for (const term of ["이 전제가 틀리면", "참석 인원 78명", "예약 확인서 수령", "근거로 해소됨"]) assert.ok(markdown.includes(term), term);
  const unresolved = markdown.split("\n## 합의하지 못한 점\n")[1].split("\n## ")[0];
  const [issuesMd, waitingMd] = unresolved.split("\n### 양쪽 모두 아직 답하지 않음\n");
  const ids = (part) => [...part.matchAll(/^- ((?:O|C)R2&#45;\d+) ·/gm)].map((m) => m[1]);
  assert.deepEqual(ids(issuesMd), ["OR2&#45;1"]);
  assert.deepEqual(ids(waitingMd), ["CR2&#45;1"]);
  const saved = JSON.parse(await download("#download-json"));
  assert.equal(saved.execution_mode, "demo");
  assert.equal(saved.completed_rounds, 2);
  assert.equal(saved.outcome, "conditional agreement");
  assert.ok(saved.past_rounds[0].evidence_responses.some((r) => r.reason === "owner_skipped"));
  assert.deepEqual(saved.report.body.claims[0].resolution.evidence_ids, ["A2"]);
  for (const position of Object.values(saved.confirmations)) {
    assert.equal(position.open_premises[0].otherwise_option_id, "P2");
    assert.deepEqual(position.established_facts[0].evidence_ids, ["A2"]);
    assert.deepEqual(position.implementation_actions, ["예약 확인서 수령"]);
  }
  console.log("Chrome demo review and both report downloads passed.");

  // The Ledger option appears only after a connection is saved in Settings.
  const ledgerToken = "github_pat_" + "fixtureLedger".repeat(2);
  const github = async (url) => new URL(url).pathname.endsWith("/issues") ? Response.json([])
    : Response.json({ full_name: "Example/Ledger", private: false, visibility: "public", has_issues: true });
  liveApp = createLocalApp({ provider: createDemoModels(), github: { send: github },
    connections: createConnections({ env: {}, store: null }), runStore: { status: () => ({ enabled: false }), save() {} } });
  const live = await browser.newPage();
  await live.goto(await listenLoopback(liveApp.server));
  await live.fill("#code", liveApp.code);
  await live.click("#sign-in button");
  await live.waitForSelector("#open-settings:visible");
  const ledgerHidden = () => live.locator("#ledger-fields").evaluate((element) => element.hidden);
  assert.equal(await ledgerHidden(), true);
  await live.click("#open-settings");
  await live.click("#ledger-settings summary");
  await live.fill("#ledger-connection-repo", "https://github.com/example/ledger");
  await live.fill("#ledger-connection-pat", ledgerToken);
  await live.click("#save-ledger");
  await live.waitForSelector("#ledger-connection li");
  assert.match(await live.locator("#ledger-connection").innerText(), /Example\/Ledger · 공개 · 토큰 저장됨/);
  assert.equal(await live.inputValue("#ledger-connection-pat"), "");
  assert.ok(!(await live.content()).includes(ledgerToken));
  await live.click("#settings .dialog-heading button");
  assert.equal(await ledgerHidden(), false);
  await live.check("input[name=ledgerEnabled]");
  assert.equal(await live.inputValue("#repo"), "Example/Ledger");
  assert.equal(await live.locator("#ledger-mode option[value=full]").evaluate((option) => option.disabled), true);
  await live.waitForSelector("#ledger-public-warning:visible");
  await live.click("#open-settings");
  await live.getByRole("button", { name: "Example/Ledger Ledger 연결 삭제" }).click();
  await live.waitForSelector("#ledger-connection li", { state: "detached" });
  assert.equal(await ledgerHidden(), true);
  console.log("Ledger settings connect, show the review option and delete in Chrome.");
} finally {
  await browser.close();
  if (app.server.listening) await new Promise((resolve) => app.server.close(resolve));
  if (liveApp?.server.listening) await new Promise((resolve) => liveApp.server.close(resolve));
}
