import { createHash } from "node:crypto";

const repoName = /^[a-z\d-]+\/[a-z\d_.-]+$/i;
const sha = /^[a-f\d]{40}$/;
const maxFileBytes = 48 * 1024;
const excerptLength = 3600;
export const INITIAL_REPOSITORY_FILES = 6;
export const MAX_REPOSITORY_UNITS = 12;
const excluded = /(^|\/)(?:\.git|node_modules|vendor|dist|build|coverage|secrets?|credentials?)(?:\/|$)|(^|\/)\.(?:env(?:\.|$)|npmrc$|netrc$|ssh\/|aws\/)|\.(?:pem|key|pfx|p12|jks|crt|cer|keystore|lock)$|(?:^|\/)(?:id_(?:rsa|dsa|ecdsa|ed25519)|package-lock\.json|pnpm-lock\.yaml)$/i;
const sourceFile = /(?:^|\/)(?:readme|makefile|dockerfile)(?:\.[^/]+)?$|\.(?:mdx?|rst|txt|jsonc?|ya?ml|toml|xml|graphql|sql|css|s[ac]ss|html?|[cm]?[jt]sx?|vue|svelte|py|go|rs|java|kt|kts|cs|rb|php|exs?|erl|hrl|swift|c|cc|cpp|h|hpp|sh|ps1|lua|dart|proto)$/i;
const likelySecret = /-----BEGIN [^-\r\n]*PRIVATE KEY-----|\b(?:github_pat_[\w]{20,}|gh[pousr]_[\w]{20,}|sk-(?:ant-|proj-)?[\w-]{24,}|AKIA[A-Z\d]{16}|xox[baprs]-[\w-]{12,}|[sr]k_(?:live|test)_[A-Za-z\d]{16,}|eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{8,})\b/;
const passwordAssignment = /(?:^|[\s{,;])(?:["']?(?:[A-Z][\w-]*[_-])?(?:password|passwd|passphrase|pwd)["']?)[ \t]*[:=][ \t]*(?:"[^"\r\n$][^"\r\n]*"|'[^'\r\n$][^'\r\n]*'|[a-z\d][^\s,;#"'{}()[\]]{7,}(?=[ \t]*(?:#|[\r\n]|$)))/i;

export function normalizeRepository(value) {
  if (typeof value !== "string") return null;
  const name = value.trim().replace(/^https:\/\/github\.com\//i, "").replace(/\/$/, "").replace(/\.git$/i, "");
  return name.length <= 180 && repoName.test(name) && !/(?:\/\.|\/\.\.)$/.test(name) ? name : null;
}

function terms(value) {
  return value.normalize("NFKC").replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];
}

function excerpt(content, start, boundary, anchorEnd = start) {
  let end = Math.min(start + excerptLength, boundary);
  const newline = content.lastIndexOf("\n", end - 1) + 1;
  if (end < content.length && newline >= Math.max(anchorEnd, start + excerptLength * 0.65)) end = newline;
  if (/[\uD800-\uDBFF]/.test(content[end - 1] ?? "")) end--;
  return { text: content.slice(start, end), start, end };
}

function sectionEvidence(file, snapshot, content, range) {
  const { text, start, end } = range;
  if (!text.trim()) return null;
  const startLine = content.slice(0, start).split("\n").length;
  return { id: file.id, path: file.path, text, grade: "git_snapshot", repository: snapshot.name, revision: snapshot.revision,
    fetched_at: new Date().toISOString(), partial: start > 0 || end < content.length, truncated: start > 0 || end < content.length,
    start_line: startLine, end_line: startLine + text.replace(/\n$/, "").split("\n").length - 1,
    range_start: start, range_end: end, sha256: createHash("sha256").update(text).digest("hex") };
}

function nextSection(content, seen, anchors) {
  if (!anchors.length) return seen.length ? null : excerpt(content, 0, content.length);
  const unread = [];
  let start = 0;
  for (const range of seen.sort((a, b) => a.range_start - b.range_start)) {
    if (range.range_start > start) unread.push([start, range.range_start]);
    start = Math.max(start, range.range_end);
  }
  if (start < content.length) unread.push([start, content.length]);
  for (const anchor of anchors) {
    const literal = new RegExp(anchor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
    for (const [gapStart, gapEnd] of unread) {
      const match = literal.exec(content.slice(gapStart, gapEnd));
      if (!match) continue;
      const at = gapStart + match.index;
      const near = Math.max(gapStart, at - 550);
      const newline = content.indexOf("\n", near);
      let from = newline >= near && newline < at ? newline + 1 : near;
      if (/[\uDC00-\uDFFF]/.test(content[from] ?? "")) from++;
      return excerpt(content, from, gapEnd, at + match[0].length);
    }
  }
  return null;
}

export function createRepositoryAccess(send = fetch) {
  async function get(name, token, resource, limit = 384_000) {
    const url = new URL("/repos/" + name + resource, "https://api.github.com");
    try {
      const response = await send(url, { redirect: "error", signal: AbortSignal.timeout(12_000), headers: {
        authorization: "Bearer " + token, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28"
      } });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error("repository_access_failed");
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > limit) throw new Error("repository_scope_limit");
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
    } catch (error) {
      if (error.message === "repository_scope_limit") throw error;
      throw new Error("repository_access_failed");
    }
  }

  async function resolve({ name, token, branch }) {
    const data = await get(name, token, "/commits/" + encodeURIComponent("heads/" + branch) + "?per_page=1");
    if (!sha.test(data.sha ?? "") || !sha.test(data.commit?.tree?.sha ?? "")) throw new Error("repository_access_failed");
    return { revision: data.sha, tree: data.commit.tree.sha };
  }

  function readFile(connection, file, cache) {
    if (!cache.has(file.oid)) cache.set(file.oid, (async () => {
      try {
        const blob = await get(connection.name, connection.token, "/git/blobs/" + file.oid, 96_000);
        if (blob.sha !== file.oid || blob.size !== file.size || blob.encoding !== "base64" || typeof blob.content !== "string") return null;
        const bytes = Buffer.from(blob.content, "base64");
        if (bytes.length !== file.size || createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex") !== file.oid) return null;
        const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        // Use normalized line breaks for stable line and character ranges on Windows checkouts.
        return !content.trim() || /\0/.test(content) || likelySecret.test(content) || passwordAssignment.test(content)
          ? null : content.replace(/\r\n?/g, "\n");
      } catch { return null; }
    })());
    return cache.get(file.oid);
  }

  return {
    async verify(nameInput, token) {
      const name = normalizeRepository(nameInput);
      if (!name || typeof token !== "string" || !/^github_pat_[A-Za-z0-9_]{20,244}$/.test(token)) throw new Error("invalid_repository_credentials");
      const data = await get(name, token, "");
      if (typeof data.default_branch !== "string" || !data.default_branch || normalizeRepository(data.full_name)?.toLowerCase() !== name.toLowerCase()) {
        throw new Error("repository_access_failed");
      }
      const connection = { name: data.full_name, token, branch: data.default_branch };
      await resolve(connection);
      return connection;
    },
    async candidates(connection, narrative) {
      const { name, token, branch } = connection;
      const { revision, tree } = await resolve(connection);
      const listing = await get(name, token, "/git/trees/" + tree + "?recursive=1", 8 * 1024 * 1024);
      if (!Array.isArray(listing.tree)) throw new Error("repository_access_failed");
      if (listing.truncated) throw new Error("repository_scope_limit");
      const agenda = new Set(terms(narrative).slice(0, 350));
      const files = listing.tree.filter(({ mode, type, size, path, sha: oid }) =>
        type === "blob" && ["100644", "100755"].includes(mode) && sha.test(oid ?? "") && Number.isSafeInteger(size) &&
        size > 0 && size <= maxFileBytes && typeof path === "string" && path.length <= 220 && !/[\u0000-\u001f]/.test(path) &&
        !excluded.test(path) && sourceFile.test(path))
        .map(({ path, sha: oid, size }) => {
          const matches = terms(path).filter((term) => agenda.has(term)).length;
          return { path, oid, size, score: matches * 5 + (/^readme\b/i.test(path) ? 3 : 0) - path.split("/").length / 10 };
        })
        .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
        .slice(0, 120).map(({ path, oid, size }, index) => ({ id: "R" + (index + 1), path, oid, size }));
      return { name, branch, revision, files };
    },
    async evidence(connection, snapshot, fileIds, cache = new Map()) {
      const indexed = new Map(snapshot.files.map((file) => [file.id, file]));
      const files = fileIds.map((id) => indexed.get(id)).filter(Boolean);
      const results = await Promise.all(files.map(async (file) => {
        const content = await readFile(connection, file, cache);
        return content && sectionEvidence(file, snapshot, content, excerpt(content, 0, content.length));
      }));
      return { files: results.filter(Boolean), skipped: files.filter((_, index) => !results[index]).map(({ path }) => path) };
    },
    async evidenceSection(connection, snapshot, target, existing, cache) {
      const file = snapshot.files.find(({ id }) => id === target.file_id);
      if (!file) return null;
      const seen = existing.filter((item) => item.path === file.path);
      if (seen.length && (!target.anchors.length || seen.some((item) => !item.truncated))) return null;
      const content = await readFile(connection, file, cache);
      if (!content) return null;
      const range = nextSection(content, seen, target.anchors);
      return range && sectionEvidence(file, snapshot, content, range);
    }
  };
}
