export const MAX_MATERIAL_LINKS = 10;

function trimProsePunctuation(value) {
  const opening = { ")": "(", "]": "[", "}": "{" };
  const balance = { "(": 0, "[": 0, "{": 0 };
  for (let index = 0; index < value.length; index++) {
    const character = value[index];
    if (Object.hasOwn(balance, character)) balance[character]++;
    if (Object.hasOwn(opening, character) && --balance[opening[character]] < 0) {
      value = value.slice(0, index);
      break;
    }
  }
  return value.replace(/[.,;:…]+$/u, "");
}

export function materialLinks(text) {
  const matches = text.matchAll(/(?<![\p{L}\p{N}_])https:\/\/[^\s<>"'`“”‘’「」『』〈〉《》【】（）。！？、，；：]+/giu);
  const links = new Set();
  for (const [value] of matches) {
    try {
      const url = new URL(trimProsePunctuation(value));
      if (url.protocol !== "https:") continue;
      url.hash = "";
      links.add(url.href);
    } catch { /* Incomplete URLs can appear as the user types. */ }
  }
  return [...links];
}

export function referencedRepositories(text, names) {
  const connected = new Map(names.map((name) => [name.toLowerCase(), name]));
  const references = text.matchAll(/(?<![\w./@-])(?:https:\/\/github\.com\/)?([a-z\d-]+\/[a-z\d_.-]+)/gi);
  return [...new Set([...references].map(([, name]) => {
    const candidate = name.replace(/\.+$/, "").toLowerCase();
    return connected.get(candidate) ?? connected.get(candidate.replace(/\.git$/, ""));
  }).filter(Boolean))];
}

export function githubRepositoryLink(url) {
  const value = new URL(url);
  if (value.hostname !== "github.com") return null;
  return value.pathname.split("/").slice(1, 3).join("/").replace(/\.git$/i, "").toLowerCase();
}
