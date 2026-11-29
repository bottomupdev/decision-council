function decode(value) {
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return value.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-f]+);/gi, (raw, key) => {
    if (key[0] !== "#") return named[key.toLowerCase()];
    const cp = key[1].toLowerCase() === "x" ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : raw;
  });
}
export const cjk = /[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
export const containsPhrase = (words, phrase) => cjk.test(phrase) ? words.includes(phrase) : (" " + words + " ").includes(" " + phrase + " ");
export const documentWords = (value) => decode(value).normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
const rawTags = new Set(["script", "style", "template"]);
const plain = (parts) => decode(parts.join("")).replace(/\s+/g, " ").trim();

export function extractHtmlText(html, question, sectionHeading, phrases = []) {
  const scope = question && !sectionHeading ? " " + documentWords(question) + " " : "";
  const target = sectionHeading ? documentWords(sectionHeading) : "";
  const tagPattern = /<(\/?)([a-z][a-z\d:-]*)(?=[\s/>]|$)[^<>]*(?:>|(?=<)|$)/iy;
  const parts = [];
  const matches = [];
  const headings = [];
  let mainStart = null;
  let mainEnd = null;
  let heading = null;
  let cursor = 0;
  while (cursor < html.length) {
    const start = html.indexOf("<", cursor);
    if (start === -1) {
      parts.push(html.slice(cursor));
      break;
    }
    if (start > cursor) parts.push(html.slice(cursor, start));
    cursor = start + 1;
    if (html.startsWith("<!--", start)) {
      const end = html.indexOf("-->", start + 4);
      cursor = end < 0 ? html.length : end + 3;
      parts.push(" ");
      continue;
    }
    tagPattern.lastIndex = start;
    const tag = tagPattern.exec(html);
    if (!tag) {
      if (html[cursor] === "!" || html[cursor] === "?") {
        while (cursor < html.length && html[cursor] !== "<" && html[cursor++] !== ">") { /* Skip declarations. */ }
      } else if (html[cursor] !== "<") parts.push("<");
      continue;
    }
    cursor = tagPattern.lastIndex;
    const name = tag[2].toLowerCase();
    if (html[cursor - 1] !== ">") continue;
    const closing = Boolean(tag[1]);
    if (rawTags.has(name) && !closing) {
      const endTag = new RegExp("</" + name + "\\s*>", "gi");
      endTag.lastIndex = cursor;
      cursor = endTag.exec(html) ? endTag.lastIndex : html.length;
    } else if (name === "main") {
      if (!closing && mainStart === null) mainStart = parts.length;
      if (closing && mainStart !== null && mainEnd === null) mainEnd = parts.length;
    } else if ((scope || target) && /^h[1-6]$/.test(name)) {
      if (!closing) heading = { name, start: parts.length };
      else if (heading?.name === name) {
        const text = plain(parts.slice(heading.start));
        const level = Number(name[1]);
        if (target) headings.push({ start: heading.start, bodyStart: parts.length, level, text: text.slice(0, 300) });
        if (text.length <= 300 && matches.length < 128) {
          const phrase = documentWords(text);
          if (level >= 2 && level <= 5 && phrase.includes(" ") && scope.includes(" " + phrase + " ")) {
            matches.push({ index: heading.start, length: phrase.length });
          }
        }
        heading = null;
      }
    }
    parts.push(" ");
  }
  const start = mainStart ?? 0;
  const end = mainEnd ?? parts.length;
  if (sectionHeading) {
    const found = [];
    for (const [i, match] of headings.entries()) {
      if (match.start < start || match.start >= end || documentWords(match.text) !== target) continue;
      const next = headings.slice(i + 1).find((h) => h.level <= match.level && h.start < end);
      const stop = next?.start ?? end;
      const text = plain(parts.slice(match.bodyStart, stop));
      if (!phrases.every((p) => containsPhrase(documentWords(text), p))) continue;
      if (found.length) { found[0].ambiguous_heading = true; break; }
      const outside = documentWords(plain([...parts.slice(0, match.start), " ", ...parts.slice(stop)]));
      found.push({ text, focused: true, section_heading: match.text, page_level: match.level === 1,
        section_complete: Boolean(next) || mainEnd !== null,
        distinctive: phrases.some((p) => !containsPhrase(outside, p)) });
    }
    if (!found.length && headings.some((h) => documentWords(h.text) === target)) throw new Error("section_not_relevant");
    return found[0] ?? { text: "", focused: false };
  }
  const section = matches.reduce((best, entry) => entry.index >= start && entry.index < end && entry.length > best.length
    ? entry : best, { index: start, length: 0 });
  return { text: plain(parts.slice(section.index, end)), focused: section.index > start };
}

export function extractTextSection(body, heading, phrases) {
  if (!heading) return { text: body.trim(), focused: false };
  const escape = (value) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  let fenced = null, headings = 0;
  const lines = body.split(/\r?\n/).map((line) => {
    const fence = /^\s{0,3}(\x60{3,}|~{3,})/.exec(line)?.[1];
    if (fence && !fenced) fenced = fence;
    else if (fence && fenced && fence[0] === fenced[0] && fence.length >= fenced.length) fenced = null;
    const h = !fenced && /^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/.exec(line);
    if (!h) return escape(line);
    headings++;
    return "<h" + h[1].length + ">" + escape(h[2]) + "</h" + h[1].length + ">";
  });
  if (headings) return extractHtmlText(lines.join("\n"), null, heading, phrases);
  return { text: body.trim(), focused: false, page_level: true, section_heading: heading, distinctive: true };
}
