import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { windowsPowerShell } from "./executables.mjs";

const modelVariables = { openai: "OPENAI_API_KEY", claude: "ANTHROPIC_API_KEY" };

function protect(text, encrypt, executable) {
  const command = encrypt
    ? "$bytes=$utf8.GetBytes([Console]::In.ReadToEnd()); [Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($bytes,$null,'CurrentUser')))"
    : "$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd()); [Console]::Write($utf8.GetString([Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,'CurrentUser')))";
  const preamble = "$ErrorActionPreference='Stop'; $utf8=[Text.UTF8Encoding]::new($false); [Console]::InputEncoding=$utf8; [Console]::OutputEncoding=$utf8; " +
    "$null=[Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a'); ";
  const result = spawnSync(executable, ["-NoProfile", "-NonInteractive", "-Command", preamble + command], {
    input: text, encoding: "utf8", windowsHide: true, timeout: 8000,
    env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(OPENAI_|ANTHROPIC_|COUNCIL_|GH_TOKEN$|GITHUB_TOKEN$)/i.test(name)))
  });
  if (result.status !== 0 || !result.stdout) throw new Error("credential_storage_failed");
  return result.stdout;
}

export function windowsConnectionStore(env = process.env, platform = process.platform) {
  if (platform !== "win32" || !env.LOCALAPPDATA) return null;
  const file = join(env.LOCALAPPDATA, "DecisionCouncil", "connections.dpapi");
  const executable = () => windowsPowerShell(process.env);
  return {
    load() {
      try { return JSON.parse(protect(readFileSync(file, "utf8"), false, executable())); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    },
    save(value) {
      const encrypted = protect(JSON.stringify(value), true, executable());
      mkdirSync(dirname(file), { recursive: true });
      const pending = file + "." + randomUUID();
      try {
        writeFileSync(pending, encrypted, { flag: "wx" });
        renameSync(pending, file);
      } finally { rmSync(pending, { force: true }); }
    }
  };
}

export function createConnections({ env = process.env, store = windowsConnectionStore(env) } = {}) {
  let saved = { models: {}, repositories: [], ledger: null };
  let storageFailed = false;
  try { saved = { ...saved, ...store?.load() }; }
  catch { storageFailed = true; }
  const key = (side) => saved.models[side] || env[modelVariables[side]]?.trim();
  const save = (next) => {
    if (storageFailed) throw new Error("credential_storage_failed");
    try { store?.save(next); }
    catch { throw new Error("credential_storage_failed"); }
    saved = next;
  };
  return {
    key,
    ready: () => Boolean(key("openai") && key("claude")),
    executionMode: () => saved.executionMode,
    saveExecutionMode(executionMode) {
      if (saved.executionMode !== executionMode) save({ ...saved, executionMode });
    },
    status: () => ({
      storage: storageFailed ? "unavailable" : store ? "windows" : "session",
      models: Object.fromEntries(Object.keys(modelVariables).map((side) =>
        [side, saved.models[side] ? "saved" : key(side) ? "environment" : null])),
      repositories: saved.repositories.map(({ name, branch }) => ({ name, branch })),
      ledger: saved.ledger ? { name: saved.ledger.name, visibility: saved.ledger.visibility, status: "saved" } : null
    }),
    saveModels(input) {
      const changes = {};
      for (const side of Object.keys(modelVariables)) {
        if (!Object.hasOwn(input, side)) continue;
        const value = input[side];
        if (value !== null && (typeof value !== "string" || !/^[\x21-\x7e]{12,512}$/.test(value))) throw new Error("invalid_credentials");
        changes[side] = value;
      }
      if (!Object.keys(changes).length) throw new Error("invalid_credentials");
      const models = { ...saved.models };
      for (const [side, value] of Object.entries(changes)) {
        if (value === null) delete models[side];
        else models[side] = value;
      }
      const next = { ...saved, models };
      if (next.executionMode === "live" && Object.entries(modelVariables).some(([side, name]) => !(models[side] || env[name]?.trim()))) {
        next.executionMode = "demo";
      }
      save(next);
    },
    repository(name) {
      if (typeof name === "string") return saved.repositories.find((item) => item.name.toLowerCase() === name.toLowerCase());
    },
    saveRepository(item) {
      const previous = this.repository(item.name);
      if (!previous && saved.repositories.length >= 20) throw new Error("repository_connection_limit");
      save({ ...saved, repositories: [...saved.repositories.filter((row) => row !== previous), item] });
    },
    removeRepository(name) {
      const previous = this.repository(name);
      if (!previous) throw new Error("repository_not_connected");
      save({ ...saved, repositories: saved.repositories.filter((item) => item !== previous) });
    },
    // One Ledger connection at a time. Saving replaces the previous one.
    ledger: () => saved.ledger ?? undefined,
    saveLedger({ name, token, visibility }) {
      save({ ...saved, ledger: { name, token, visibility } });
    },
    removeLedger() {
      if (!saved.ledger) throw new Error("ledger_not_connected");
      save({ ...saved, ledger: null });
    }
  };
}
