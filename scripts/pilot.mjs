import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createLocalApp, listenLoopback } from "../src/server.mjs";
import { createConnections } from "../src/connections.mjs";
import { createGitHubApi } from "../src/github.mjs";
import { bindReport } from "../src/ledger.mjs";
import { freezeReport } from "../src/report.mjs";

// The Ledger comes only from the connection saved in the app's Settings (on
// Windows, the DPAPI store). Without one, the pilot runs without Ledger modes.
export async function runPilot({ connections, makeApp = () => createLocalApp({ initialMode: "live", connections: connections ??= createConnections() }),
  githubSend, scenario, approveRevision = false, approveConditions = false, pause = delay, print = console.log } = {}) {
  if (scenario && !["openai", "claude"].includes(scenario)) throw new Error("pilot_scenario_invalid");
  const { server, code } = makeApp();
  const origin = await listenLoopback(server);
  let cookie;
  async function api(path, body) {
    const response = await fetch(origin + path, {
      method: body ? "POST" : "GET",
      headers: { origin, ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    if (path === "/api/session") cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? "http_" + response.status);
    return result;
  }
  const approved = { title: "Release format evaluation", question: "Which format should a small open-source project use for human-readable decision records?",
    criteria: "Readability in GitHub, reviewable diffs, archival convenience", options: ["Markdown", "JSON"],
    materials: "Synthetic case: the team reviews each release record in a GitHub pull request." };
  try {
    await api("/api/session", { code });
    const config = await api("/api/config");
    if (config.demo || (scenario !== "openai" && !config.web)) throw new Error("pilot_configuration_incomplete");
    const repository = config.ledger ? config.ledgerRepo : null;
    if (!repository) print(JSON.stringify({ ledger: "not_connected", note: "No Ledger connection is saved in Settings; running without Ledger modes." }));
    else if (config.ledgerVisibility !== "private") print(JSON.stringify({ ledger: config.ledgerVisibility,
      note: "The Ledger repository is not private; the full-mode case records metadata_only instead." }));
    for (const { webApproval, ...variant } of [
      { narrator: "openai", ledgerMode: "metadata_only" },
      { narrator: "claude", ledgerMode: "full", research: "web",
        webApproval: { scope: "question", question: "What Markdown formatting and link features are documented by GitHub for project decision records?" },
        domains: { allowed_domains: ["docs.github.com"] } }
    ].filter((variant) => !scenario || variant.narrator === scenario)) {
      if (!repository) delete variant.ledgerMode;
      else if (config.ledgerVisibility !== "private") variant.ledgerMode = "metadata_only";
      const prep = await api("/api/preparations", { ...approved, ...variant, ...(repository ? { ledgerRepo: repository } : {}) });
      let run = await api("/api/runs", { preparation_id: prep.id, web_approval: webApproval });
      const path = "/api/runs/" + run.id;
      const end = Date.now() + 15 * 60_000;
      let conditionAction;
      while (Date.now() < end) {
        if (approveRevision && run.phase === "waiting_for_owner" && run.reason === "fidelity_unresolved" && run.available.revise) {
          await api(path + "/actions", { action: "revise", action_id: "pilot-revise-" + run.report.body.version, state_version: run.state_version });
        } else if (run.phase === "waiting_for_owner" && run.reason === "conditions_pending") {
          conditionAction = approveConditions && run.available.check_conditions ? "check_conditions" : "finish";
          await api(path + "/actions", { action: conditionAction, action_id: "pilot-pending-conditions", state_version: run.state_version });
        } else if (run.phase === "waiting_for_owner" && run.reason === "owner_questions") {
          await api(path + "/actions", { action: "answer_questions", answers: {}, action_id: "pilot-skip-questions-" + run.round, state_version: run.state_version });
        } else if (["finished", "waiting_for_owner", "cancelled"].includes(run.phase) && run.record !== "saving") break;
        await pause(1000);
        run = await api(path);
      }
      if (!["finished", "waiting_for_owner", "cancelled"].includes(run.phase)) throw new Error("pilot_run_timeout");
      const record = await api(path + "/export.json");
      print(JSON.stringify({ narrator: variant.narrator, ledger_mode: variant.ledgerMode ?? null, phase: run.phase,
        outcome: run.outcome, reason: run.reason, calls: run.calls, slot_failures: run.slot_failures, record: run.record, record_url: run.record_url,
        condition_agreement: run.agreement?.conditions.status, condition_action: conditionAction,
        ...(run.reason === "fidelity_unresolved" ? { fidelity_feedback: Object.entries(run.confirmations ?? {})
          .filter(([, answer]) => answer.fidelity === "inaccurate" || answer.narrative_fair === "no")
          .map(([side, answer]) => ({ side, reason: (answer.narrative_feedback?.reason ?? answer.reason).slice(0, 1200) })) } : {}),
        research: run.research, source_grades: Object.fromEntries(Object.entries(Object.groupBy(run.evidence, ({ grade }) => grade))
          .map(([grade, rows]) => [grade, rows.length])),
        attempts: record.attempts.map(({ side, stage, outcome, usage, served_model }) => ({ side, stage, outcome, usage, served_model })) }));
      if (run.phase !== "finished" || !run.confirmations || (repository && run.record !== "complete")) throw new Error("pilot_run_incomplete");
      if (variant.research && ["openai", "claude"].some((side) => !(run.research[side]?.searches > 0))) throw new Error("pilot_search_usage_missing");
      if (repository && variant.ledgerMode === "metadata_only") {
        const ledger = connections?.ledger();
        if (ledger?.name !== repository) throw new Error("pilot_binding_read_failed");
        const issuePath = new URL(run.record_url).pathname.slice(1);
        const comments = await createGitHubApi(ledger.token, githubSend)("GET", "repos/" + issuePath + "/comments")
          .catch(() => { throw new Error("pilot_binding_read_failed"); });
        const values = comments.map(({ body }) => /"commitment"\s*:\s*"([a-f0-9]{64})"/.exec(body)?.[1]).filter(Boolean);
        const { outcome, confirmations, ...body } = record.report.body;
        const digest = freezeReport(body).digest;
        const expected = bindReport({ runId: run.id, reportVersion: body.version, reportDigest: digest, key: Buffer.from(record.report_binding_key, "hex") });
        if (digest !== record.report.digest || !values.includes(expected)) throw new Error("pilot_binding_invalid");
      }
    }
  } finally { await new Promise((resolve) => server.close(resolve)); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.env.COUNCIL_RUN_LIVE_PILOT !== "1") {
    process.stderr.write("Set COUNCIL_RUN_LIVE_PILOT=1 to approve the live, billable run.\n");
    process.exitCode = 1;
  } else {
    await runPilot({ scenario: process.env.COUNCIL_PILOT_CASE,
      approveRevision: process.env.COUNCIL_PILOT_APPROVE_REVISION === "1",
      approveConditions: process.env.COUNCIL_PILOT_APPROVE_CONDITIONS === "1" }).catch((error) => {
      process.stderr.write("Pilot: " + error.message + "\n");
      process.exitCode = 1;
    });
  }
}
