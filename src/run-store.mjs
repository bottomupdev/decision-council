import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

export function createRunStore(directory = process.env.COUNCIL_RUNS_DIR || join(
  process.platform === "win32" ? process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local") :
    process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "DecisionCouncil", "runs")) {
  const path = resolve(directory);
  const preferences = join(path, ".preferences.json");
  let enabled = true;
  try { enabled = JSON.parse(readFileSync(preferences, "utf8")).autoSave === true; }
  catch (error) { if (error.code !== "ENOENT") enabled = false; }
  function write(target, value) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") chmodSync(path, 0o700);
    const temp = join(path, "." + randomUUID() + ".tmp");
    try {
      writeFileSync(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
      renameSync(temp, target);
    } finally { rmSync(temp, { force: true }); }
  }
  return { status: () => ({ enabled, path }),
    configure(value) {
      if (typeof value !== "boolean") throw new Error("invalid_input");
      write(preferences, { autoSave: value });
      enabled = value;
    },
    save(result) {
      if (!enabled) return;
      if (!/^[a-f0-9-]{36}$/.test(result.id)) throw new Error("invalid_run");
      write(join(path, result.id + ".json"), result);
    }
  };
}
