import { createHash } from "node:crypto";

export const LEDGER_SCHEMA_VERSION = 1;
export const CHUNK_LIMIT = 60_000;
const GITHUB_COMMENT_LIMIT = 65_536;

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

const ROLES = Object.freeze(["openai", "claude", "app"]);
const KINDS = Object.freeze(["original", "summary"]);
const LABEL_RE = /^[a-z][a-z0-9_]{0,39}$/;
const HEADER_RE = /^Decision Council record \(full\) · part (\d+) of (\d+) · sha256 ([0-9a-f]{64})$/;
const SEGMENT_RE = /^#### (openai|claude|app) · ([a-z][a-z0-9_]{0,39}) · (original|summary \(not the original\)|metadata) · segment (\d+)\/(\d+)$/;
const HEADER_RESERVE = 200;
const SEGMENT_RESERVE = 140;

function longestBacktickRun(text) {
  let best = 0;
  for (const m of text.matchAll(/`+/g)) best = Math.max(best, m[0].length);
  return best;
}

// A fence longer than any backtick run in the text, at least three.
export function fenceFor(text) {
  return "`".repeat(Math.max(3, longestBacktickRun(text) + 1));
}

function canonical(metaText, artifacts) {
  return JSON.stringify([LEDGER_SCHEMA_VERSION, metaText, artifacts.map((a) => [a.role, a.label, a.kind, a.text])]);
}

function validateArtifacts(artifacts) {
  if (!Array.isArray(artifacts)) throw new Error("artifacts must be an array");
  const originals = new Set();
  for (const a of artifacts) {
    if (!ROLES.includes(a?.role)) throw new Error(`artifact role must be one of ${ROLES.join(", ")}`);
    if (typeof a.label !== "string" || !LABEL_RE.test(a.label)) throw new Error(`artifact label must match ${LABEL_RE}`);
    if (!KINDS.includes(a.kind)) throw new Error(`artifact kind must be one of ${KINDS.join(", ")}`);
    if (typeof a.text !== "string") throw new Error("artifact text must be a string");
    const id = `${a.role}/${a.label}`;
    if (a.kind === "original") {
      if (originals.has(id)) throw new Error(`duplicate original for ${id}`);
      originals.add(id);
    } else if (!originals.has(id)) {
      // A summary is labelled separately and never stands in for the original.
      throw new Error(`summary for ${id} has no preceding original`);
    }
  }
}

// Cut at a Unicode boundary within the remaining UTF-8 byte budget.
function cutHead(text, size) {
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    bytes += Buffer.byteLength(char);
    if (bytes > size) break;
    end += char.length;
  }
  return text.slice(0, end);
}

// Renders ordered comment bodies below the byte limit.
// The application supplies the record metadata. Artifacts are
// { role: openai|claude|app, label, kind: original|summary, text } and are rendered verbatim.
export function renderFullRecord({ meta, artifacts }, { limit = CHUNK_LIMIT } = {}) {
  if (!Number.isInteger(limit) || limit < 1_000 || limit > GITHUB_COMMENT_LIMIT) throw new Error("limit out of range");
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) throw new Error("meta must be an object");
  validateArtifacts(artifacts);
  const metaText = JSON.stringify(meta, null, 2);
  const items = [
    { role: "app", label: "record_metadata", kind: "metadata", lang: "json", text: metaText },
    ...artifacts.map((a) => ({ role: a.role, label: a.label, kind: a.kind === "summary" ? "summary (not the original)" : "original", lang: "text", text: a.text }))
  ];
  const hash = sha256(canonical(metaText, artifacts));

  // Greedy layout: fill each comment up to the limit, splitting long texts into segments.
  const comments = [[]];
  let room = limit - HEADER_RESERVE;
  for (const item of items) {
    const fence = fenceFor(item.text);
    const overhead = SEGMENT_RESERVE + 2 * fence.length;
    if (overhead + 4 > limit - HEADER_RESERVE) throw new Error("a backtick run is too long to fence within the comment limit");
    const segments = [];
    let rest = item.text;
    do {
      if (room - overhead < 4) {
        comments.push([]);
        room = limit - HEADER_RESERVE;
      }
      const piece = cutHead(rest, room - overhead);
      segments.push({ item, fence, text: piece });
      comments.at(-1).push(segments.at(-1));
      room -= overhead + Buffer.byteLength(piece);
      rest = rest.slice(piece.length);
    } while (rest.length > 0);
    segments.forEach((s, i) => {
      s.index = i + 1;
      s.count = segments.length;
    });
  }

  const of = comments.length;
  const bodies = comments.map((segs, i) => {
    const parts = [`Decision Council record (full) · part ${i + 1} of ${of} · sha256 ${hash}`, ""];
    for (const s of segs) {
      parts.push(`#### ${s.item.role} · ${s.item.label} · ${s.item.kind} · segment ${s.index}/${s.count}`);
      parts.push(`${s.fence}${s.item.lang}`, s.text, s.fence, "");
    }
    return parts.join("\n");
  });
  for (const body of bodies) {
    if (Buffer.byteLength(body) > limit) throw new Error("A rendered comment exceeds the byte limit.");
  }
  return bodies;
}

// Rebuilds { meta, artifacts } from comment bodies in posted order. Throws when a part is
// missing, duplicated, out of order or from another record, or when the hash differs.
export function reassemble(bodies) {
  if (!Array.isArray(bodies) || bodies.length === 0) throw new Error("no comment bodies");
  let of = null;
  let hash = null;
  const items = [];
  bodies.forEach((body, i) => {
    if (typeof body !== "string") throw new Error(`part ${i + 1} is not a string`);
    const nl = body.indexOf("\n");
    const head = HEADER_RE.exec(nl < 0 ? body : body.slice(0, nl));
    if (!head) throw new Error(`comment ${i + 1} has no record header`);
    const [part, total] = [Number(head[1]), Number(head[2])];
    if (of === null) [of, hash] = [total, head[3]];
    if (total !== of || head[3] !== hash) throw new Error(`comment ${i + 1} belongs to a different record`);
    if (part !== i + 1) throw new Error(`expected part ${i + 1}, found part ${part} (order or completeness)`);
    let pos = nl + 2; // header line and one blank line
    if (body.slice(nl, pos) !== "\n\n") throw new Error(`part ${part}: malformed header`);
    while (pos < body.length) {
      const lineEnd = body.indexOf("\n", pos);
      const seg = SEGMENT_RE.exec(body.slice(pos, lineEnd));
      if (!seg) throw new Error(`part ${part}: malformed segment heading`);
      pos = lineEnd + 1;
      const openEnd = body.indexOf("\n", pos);
      const open = /^(`{3,})(json|text)$/.exec(body.slice(pos, openEnd));
      if (!open) throw new Error(`part ${part}: malformed fence`);
      const fence = open[1];
      pos = openEnd + 1;
      const close = body.indexOf(`\n${fence}\n`, pos - 1);
      if (close < 0) throw new Error(`part ${part}: unterminated fence`);
      // The fence is longer than any backtick run in the text, so this is the closing fence.
      const text = close < pos ? "" : body.slice(pos, close);
      const afterFence = close + 1 + fence.length; // the "\n" that ends the closing fence line
      if (afterFence + 1 === body.length) pos = body.length;
      else if (body[afterFence + 1] === "\n") pos = afterFence + 2;
      else throw new Error(`part ${part}: missing blank line after a segment`);
      items.push({ role: seg[1], label: seg[2], kind: seg[3], index: Number(seg[4]), count: Number(seg[5]), text });
    }
  });
  if (of !== bodies.length) throw new Error(`record has ${of} parts, received ${bodies.length}`);

  const merged = [];
  for (const it of items) {
    const last = merged.at(-1);
    if (it.index > 1) {
      if (!last || last.role !== it.role || last.label !== it.label || last.kind !== it.kind || last.next !== it.index || last.count !== it.count) {
        throw new Error(`segment ${it.index}/${it.count} of ${it.role}/${it.label} is out of order`);
      }
      last.text += it.text;
      last.next += 1;
    } else {
      if (last && last.next <= last.count) throw new Error(`${last.role}/${last.label} is incomplete`);
      merged.push({ ...it, next: 2 });
    }
  }
  const tail = merged.at(-1);
  if (tail && tail.next <= tail.count) throw new Error(`${tail.role}/${tail.label} is incomplete`);
  const [first, ...rest] = merged;
  if (!first || first.role !== "app" || first.label !== "record_metadata" || first.kind !== "metadata") {
    throw new Error("record metadata missing");
  }
  const artifacts = rest.map((m) => {
    if (m.kind === "metadata") throw new Error("unexpected metadata segment");
    return { role: m.role, label: m.label, kind: m.kind === "original" ? "original" : "summary", text: m.text };
  });
  if (sha256(canonical(first.text, artifacts)) !== hash) throw new Error("sha256 mismatch: the record was altered");
  return { meta: JSON.parse(first.text), artifacts };
}
