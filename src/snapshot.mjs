import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { gitExecutable } from "./executables.mjs";

const execute = promisify(execFile);
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export async function loadSnapshot(input) {
  if (!input || typeof input.root !== "string" || input.root.length > 1024 || !objectId.test(input.revision) ||
      !Array.isArray(input.paths) || !input.paths.length || input.paths.length > 12 ||
      input.paths.some((p) => typeof p !== "string" || p.length > 240 || p.split("/").some((part) => !part || [".", "..", ".git"].includes(part)) ||
        /[:\\\u0000-\u001f]/.test(p))) throw new Error("snapshot_invalid");
  const root = await realpath(input.root);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:GIT_|OPENAI_|ANTHROPIC_|COUNCIL_|GH_TOKEN$|GITHUB_TOKEN$)/i.test(name)));
  const executable = await gitExecutable(root, env);
  const git = async (args, maxBuffer) => (await execute(executable, [
    "--no-replace-objects", "--literal-pathspecs", "-C", root, ...args
  ], { timeout: 7000, maxBuffer, windowsHide: true, env: { ...env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" } })).stdout;
  await git(["cat-file", "-e", input.revision + "^{commit}"], 1024);
  const listing = await git(["ls-tree", "-r", "-z", "--full-tree", input.revision, "--", ...input.paths], 32_768);
  const entries = listing.split("\0").filter(Boolean).map((entry) => /^(100644|100755) blob ([a-f0-9]+)\t(.+)$/s.exec(entry)).filter(Boolean);
  if (!entries.length || entries.length > 24) throw new Error("snapshot_scope");
  const evidence = [];
  let size = 0;
  for (const [, , id, path] of entries) {
    if (!objectId.test(id)) throw new Error("snapshot_invalid");
    const text = await git(["cat-file", "blob", id], 32_768);
    if (/[\u0000\uFFFD]/.test(text)) throw new Error("snapshot_non_text");
    size += Buffer.byteLength(text);
    if (size > 32_768) throw new Error("snapshot_too_large");
    evidence.push({ id: "G" + (evidence.length + 1), grade: "git_snapshot", revision: input.revision, path, text,
      fetched_at: new Date().toISOString(), sha256: createHash("sha256").update(text).digest("hex") });
  }
  return evidence;
}

const selection = z.strictObject({ terms: z.array(z.string()), file_ids: z.array(z.string()) });
const { $schema, ...schema } = z.toJSONSchema(selection);

export async function researchSnapshot(run, side, invoke) {
  const files = run.snapshotFiles;
  const result = await invoke({ task: "Select up to five file IDs and up to five literal search terms. The app will retrieve matching approved files.",
    question: run.brief.question, criteria: run.brief.criteria, files: files.map(({ id, path }) => ({ id, path })) },
  schema, [], run.controller.signal);
  if (result.outcome !== "completed") return { evidence: [], failure: result.outcome };
  try {
    const { terms, file_ids } = selection.parse(JSON.parse(result.text));
    const words = [...new Set(terms.slice(0, 5).map((term) => term.trim().toLowerCase()).filter((term) => term && term.length <= 80))];
    const selected = new Set(file_ids.slice(0, 5));
    const evidence = files.filter((file) => selected.has(file.id) || words.some((word) =>
      file.path.toLowerCase().includes(word) || file.text.toLowerCase().includes(word)))
      .slice(0, 8).map((file) => ({ ...file, id: side + "-" + file.id, side }));
    return { evidence, stats: { files: evidence.length } };
  } catch { return { evidence: [], failure: "invalid_model_output" }; }
}
