import { createHmac } from "node:crypto";
import { z } from "zod";
import { MODEL_OUTCOMES, PARTICIPANTS, STAGES, reviewerRole, usageSchema } from "./model.mjs";
import { reassemble } from "./ledger-record.mjs";

export const DEFAULT_STORAGE_MODE = "metadata_only";
const METADATA_SCHEMA_VERSION = 2;
const preparationStages = ["structuring", "selecting_files", "assessing_repository"];
const storageMode = z.enum([DEFAULT_STORAGE_MODE, "full"]);
const opaqueId = z.string().regex(/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const version = z.string().regex(/^r[1-9][0-9]{0,5}$/);
const issueNumber = z.number().int().positive();
const repoName = z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/)
  .refine((name) => !/\/(?:\.|\.\.)$/.test(name));
const modelId = z.string().min(1).max(200);
const metadata = z.discriminatedUnion("record_kind", [
  z.strictObject({
    record_kind: z.literal("execution"),
    run_id: opaqueId,
    side: z.enum(PARTICIPANTS).nullable(),
    provider: z.enum(PARTICIPANTS),
    role: z.enum(["reviewer1", "reviewer2", "narrator", "formatter"]),
    stage: z.enum([...STAGES, ...preparationStages]),
    round: z.number().int().nonnegative(),
    report_version: z.number().int().nonnegative().default(0),
    attempt: z.number().int().positive(),
    requested_model: modelId,
    served_model: modelId.nullable(),
    usage: usageSchema.nullable(),
    outcome: z.enum(MODEL_OUTCOMES),
    finished_at: z.iso.datetime()
  }),
  z.strictObject({ record_kind: z.literal("outcome"), run_id: opaqueId,
    outcome: z.enum(["agreement", "conditional agreement", "conditions pending", "disagreement documented", "execution incomplete", "owner no response"]),
    rounds_stop_reason: z.enum(["settled", "stalemate", "max_rounds", "owner_stopped", "budget"]).nullable() }),
  z.strictObject({
    record_kind: z.literal("report_binding"),
    run_id: opaqueId,
    report_version: version,
    commitment: digest
  })
]).refine((record) => record.record_kind !== "execution" ||
  (preparationStages.includes(record.stage) ? record.side === null && record.role === "formatter" :
    record.side !== null && record.role === (record.stage === "narrating" ? "narrator" : reviewerRole[record.side])));
const fullMetadata = z.object({ storage_mode: z.literal("full"), run_id: opaqueId });

export function bindReport({ runId, reportVersion, reportDigest, key }) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error("A report binding needs a 32-byte key.");
  const input = JSON.stringify(["decision-council-report-v1", opaqueId.parse(runId), version.parse(reportVersion), digest.parse(reportDigest)]);
  return createHmac("sha256", key).update(input, "utf8").digest("hex");
}

export function renderMetadataRecord(data, { allowedModels }) {
  const record = metadata.parse(data);
  if (record.record_kind === "execution") {
    const models = allowedModels[record.provider] ?? [];
    if (!models.includes(record.requested_model)) throw new Error("The requested model must be allowlisted for the provider.");
    if (record.served_model !== null && !models.includes(record.served_model)) record.served_model = "not_allowlisted";
  }
  const body = JSON.stringify({ schema_version: METADATA_SCHEMA_VERSION, storage_mode: DEFAULT_STORAGE_MODE, ...record }, null, 2);
  const fence = String.fromCharCode(96).repeat(3);
  return ["Decision Council execution record (metadata_only)", "", fence + "json", body, fence, ""].join("\n");
}

function issueFields(runId, mode) {
  const prefix = mode === "full" ? "[Decision Council]" : "[Council execution]";
  return {
    title: prefix + " " + runId,
    body: "## Decision Council\n- Run id: " + runId + "\n- Storage mode: " + mode
  };
}

function verifyFields(expected, actual) {
  for (const [key, value] of Object.entries(expected)) {
    if (actual?.[key] !== value) throw new Error("GitHub read-back did not match expected " + key + ".");
  }
}

// Transport contract: api(method, path, payload). A comments GET returns all pages
// in posting order. Each write is verified by an independent read.
export function createLedger({ api, allowedModels = {} }) {
  if (typeof api !== "function") throw new TypeError("Ledger needs a GitHub API adapter.");
  const activeWrites = new Set();

  async function checkRepository(repo, mode) {
    const found = await api("GET", "repos/" + repo);
    if (found?.full_name?.toLowerCase() !== repo.toLowerCase() || found.has_issues !== true) {
      throw new Error("Ledger repository could not be verified or has issues disabled.");
    }
    if (mode === "full" && (found.private !== true || found.visibility !== "private")) {
      throw new Error("Full Ledger writes require a verified private repository.");
    }
  }

  async function withIssue({ repo, runId, issue }, mode, operation) {
    repoName.parse(repo);
    opaqueId.parse(runId);
    issueNumber.parse(issue);
    const issuePath = "repos/" + repo + "/issues/" + issue;
    const key = issuePath.toLowerCase();
    if (activeWrites.has(key)) throw new Error("A Ledger write is already in progress for this issue.");
    activeWrites.add(key);
    try {
      const existing = await api("GET", issuePath);
      if (existing?.pull_request) throw new Error("A Ledger must be an issue.");
      verifyFields(issueFields(runId, mode), existing);
      const comments = await api("GET", issuePath + "/comments");
      const post = async (body) => {
        await checkRepository(repo, mode);
        const created = await api("POST", issuePath + "/comments", { body });
        const commentId = issueNumber.parse(created?.id);
        const saved = await api("GET", "repos/" + repo + "/issues/comments/" + commentId);
        verifyFields({ body }, saved);
      };
      return await operation(comments, post);
    } finally {
      activeWrites.delete(key);
    }
  }

  return Object.freeze({
    async create({ repo, runId, mode = DEFAULT_STORAGE_MODE }) {
      repoName.parse(repo);
      opaqueId.parse(runId);
      storageMode.parse(mode);
      await checkRepository(repo, mode);
      const fields = issueFields(runId, mode);
      const path = "repos/" + repo + "/issues";
      const created = await api("POST", path, fields);
      const issue = issueNumber.parse(created?.number);
      const saved = await api("GET", path + "/" + issue);
      verifyFields(fields, saved);
      return { issue, verified: true };
    },
    async verifyIssue({ repo, runId, issue, mode }) {
      repoName.parse(repo); opaqueId.parse(runId); issueNumber.parse(issue); storageMode.parse(mode);
      await checkRepository(repo, mode);
      const saved = await api("GET", "repos/" + repo + "/issues/" + issue);
      if (saved?.pull_request) throw new Error("Ledger requires an issue");
      verifyFields(issueFields(runId, mode), saved);
    },
    async appendMetadata({ repo, runId, issue, record }) {
      if (record?.run_id !== runId) throw new Error("The record belongs to a different run.");
      const body = renderMetadataRecord(record, { allowedModels });
      return withIssue({ repo, runId, issue }, DEFAULT_STORAGE_MODE, async (comments, post) => {
        if (comments.some((comment) => comment.body === body)) return { verified: true, posted: 0 };
        await post(body);
        return { verified: true, posted: 1 };
      });
    },
    async archiveFull({ repo, runId, issue, bodies }) {
      if (!Array.isArray(bodies)) throw new Error("A full archive needs an array of comment bodies.");
      const parts = [...bodies];
      const { meta } = reassemble(parts);
      if (fullMetadata.parse(meta).run_id !== runId) throw new Error("The record belongs to a different run.");
      const hash = parts[0].split("\n", 1)[0].slice(-64);
      return withIssue({ repo, runId, issue }, "full", async (comments, post) => {
        const prior = comments.map(({ body }) => body)
          .filter((body) => body.split("\n", 1)[0].endsWith(" · sha256 " + hash));
        if (prior.some((body, index) => body !== parts[index])) {
          throw new Error("Existing Ledger parts do not match this record.");
        }
        for (const body of parts.slice(prior.length)) await post(body);
        return { verified: true, posted: parts.length - prior.length };
      });
    }
  });
}
