import { execFileSync } from "node:child_process";
import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gitExecutable } from "../src/executables.mjs";

const normalize = (text) => text.normalize("NFC").toLowerCase();
const terms = [...new Set((process.env.SCRUB_TERMS ?? "").split(/[,\r\n]+/).map((term) => normalize(term.trim())).filter(Boolean))];

if (!terms.length) {
  console.log("Release scrub skipped because SCRUB_TERMS is empty.");
} else {
  try {
    const cwd = await realpath(fileURLToPath(new URL("../", import.meta.url)));
    const childEnv = { ...process.env };
    delete childEnv.SCRUB_TERMS;
    const git = await gitExecutable(cwd, childEnv);
    const paths = execFileSync(git, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { cwd, env: childEnv, encoding: "utf8", maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }).split("\0");
    let matches = 0;
    for (const name of new Set(paths.filter(Boolean))) {
      if (terms.some((term) => normalize(name).includes(term))) { matches++; continue; }
      const file = fileURLToPath(new URL("../" + name.split("/").map(encodeURIComponent).join("/"), import.meta.url));
      const entry = await lstat(file).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!entry) continue;
      const path = relative(cwd, await realpath(file));
      if (!entry.isFile() || path === ".." || path.startsWith(".." + sep) || isAbsolute(path)) throw new Error("unsafe path");
      const content = normalize(await readFile(file, "utf8"));
      if (terms.some((term) => content.includes(term))) matches++;
    }
    if (matches) {
      console.error("Release scrub found matches in " + matches + " file(s). Review the candidate locally.");
      process.exitCode = 1;
    } else console.log("Release scrub passed.");
  } catch {
    console.error("Release scrub could not safely complete the scan.");
    process.exitCode = 1;
  }
}
