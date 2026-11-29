import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const budgetProviders = ["openai", "claude"];
const microsPerDollar = 1_000_000;
const maxLimit = 100_000;
const callLease = 60 * 60_000;
const runLease = 25 * callLease;
const ownerInstance = randomUUID();
const heartbeatInterval = 30_000;
const heartbeatLimit = 120_000;
export const dollars = (micros) => micros / microsPerDollar;
export const micros = (usd) => Math.ceil(usd * microsPerDollar);

export function settleModelUsage(budget, hold, result, price, hosted = false) {
  if (!hold) return null;
  const known = result.usage && (!hosted || result.usage.web_search_requests !== null);
  const cost = known ? price(result.usage) : null;
  const rejected = ["invalid_request", "authentication_error", "access_denied", "provider_credits_exhausted"].includes(result.outcome);
  budget.settle(hold, cost !== null ? micros(cost) : rejected ? 0 : null);
  return cost;
}

export function budgetPath(env = process.env) {
  return env.COUNCIL_BUDGET_PATH || join(env.LOCALAPPDATA || env.XDG_STATE_HOME || join(homedir(), ".local", "state"),
    "DecisionCouncil", "budget.sqlite");
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== "ESRCH"; }
}

export function createBudgetStore(path, now = Date.now, isProcessAlive = processAlive) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path, { timeout: 5000 });
  db.exec(`
    PRAGMA busy_timeout = 5000;
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS budget (
      provider TEXT PRIMARY KEY, ceiling INTEGER, used INTEGER NOT NULL DEFAULT 0, uncertain INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS budget_hold (
      id TEXT PRIMARY KEY, provider TEXT NOT NULL, run_id TEXT, amount INTEGER NOT NULL, expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS budget_period_history (
      reset_at INTEGER NOT NULL, provider TEXT NOT NULL, ceiling INTEGER, used INTEGER NOT NULL, uncertain INTEGER NOT NULL
    );
  `);
  try {
    const version = db.prepare("PRAGMA user_version").get().user_version;
    if (version > 2) throw new Error("unsupported_budget_schema");
    if (version < 1) db.exec("ALTER TABLE budget_hold ADD COLUMN owner_pid INTEGER;");
    if (version < 2) db.exec(`
      ALTER TABLE budget_hold ADD COLUMN owner_instance TEXT;
      ALTER TABLE budget_hold ADD COLUMN owner_seen INTEGER;
      PRAGMA user_version = 2;
    `);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    db.close();
    throw error;
  }
  const providers = db.prepare("INSERT OR IGNORE INTO budget (provider) VALUES (?)");
  for (const provider of budgetProviders) providers.run(provider);
  const balances = db.prepare(`SELECT provider, ceiling, used, uncertain,
    coalesce((SELECT sum(amount) FROM budget_hold WHERE budget_hold.provider = budget.provider), 0) AS reserved
    FROM budget WHERE provider IN (?, ?)`);
  const expired = db.prepare("SELECT id, provider, amount FROM budget_hold WHERE run_id IS NULL AND expires <= ?");
  const discardExpired = db.prepare("DELETE FROM budget_hold WHERE expires <= ?");
  const owners = db.prepare(`SELECT owner_pid, owner_instance, max(owner_seen) AS last_seen FROM budget_hold
    WHERE owner_pid IS NOT NULL AND (owner_instance <> ? OR (owner_instance IS NULL AND owner_pid <> ?))
    GROUP BY owner_pid, owner_instance`);
  const deadCalls = db.prepare("SELECT provider, amount FROM budget_hold WHERE owner_pid = ? AND owner_instance IS ? AND run_id IS NULL");
  const discardDead = db.prepare("DELETE FROM budget_hold WHERE owner_pid = ? AND owner_instance IS ?");
  const heartbeat = db.prepare("UPDATE budget_hold SET owner_seen = ? WHERE owner_instance = ? AND owner_seen <= ?");
  const markAlive = (time) => heartbeat.run(time, ownerInstance, time - heartbeatInterval);
  const setLimit = db.prepare("UPDATE budget SET ceiling = ? WHERE provider = ?");
  const charge = db.prepare("UPDATE budget SET used = used + ?, uncertain = uncertain + ? WHERE provider = ?");
  const addHold = db.prepare(`INSERT INTO budget_hold (id, provider, run_id, amount, expires, owner_pid, owner_instance, owner_seen)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const findHold = db.prepare("SELECT provider, amount FROM budget_hold WHERE id = ?");
  const reduceHold = db.prepare("UPDATE budget_hold SET amount = amount - ?, expires = ? WHERE id = ?");
  const deleteHold = db.prepare("DELETE FROM budget_hold WHERE id = ?");
  const releaseRun = db.prepare("DELETE FROM budget_hold WHERE run_id = ?");
  const activeHold = db.prepare("SELECT 1 FROM budget_hold WHERE provider IN (?, ?) LIMIT 1");
  const archivePeriod = db.prepare(`INSERT INTO budget_period_history
    SELECT ?, provider, ceiling, used, uncertain FROM budget WHERE provider IN (?, ?) AND (used <> 0 OR uncertain <> 0)`);
  const clearUsage = db.prepare("UPDATE budget SET used = 0, uncertain = 0 WHERE provider IN (?, ?)");
  function transaction(work) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const time = now();
      markAlive(time);
      for (const hold of expired.all(time)) charge.run(0, hold.amount, hold.provider);
      discardExpired.run(time);
      for (const { owner_pid, owner_instance, last_seen } of owners.all(ownerInstance, process.pid)) {
        if (isProcessAlive(owner_pid) && (last_seen === null || last_seen + heartbeatLimit > time)) continue;
        for (const hold of deadCalls.all(owner_pid, owner_instance)) charge.run(0, hold.amount, hold.provider);
        discardDead.run(owner_pid, owner_instance);
      }
      const result = work(time);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const allBalances = () => Object.fromEntries(balances.all(...budgetProviders).map((row) => [row.provider, row]));
  const free = (row) => row.ceiling === null ? Infinity : row.ceiling - row.used - row.uncertain - row.reserved;
  const snapshot = () => Object.fromEntries(Object.entries(allBalances()).map(([provider, row]) => [provider, {
    limit_usd: row.ceiling === null ? null : dollars(row.ceiling), used_usd: dollars(row.used),
    uncertain_usd: dollars(row.uncertain), reserved_usd: dollars(row.reserved),
    remaining_usd: row.ceiling === null ? null : dollars(Math.max(0, free(row)))
  }]));
  transaction(() => {});
  const timer = path === ":memory:" ? null : setInterval(() => {
    try { markAlive(now()); }
    catch { /* Retry on the next tick. Foreground budget operations still report database errors. */ }
  }, heartbeatInterval).unref();
  return {
    status: () => transaction(snapshot),
    setLimits(limits) {
      if (!Object.keys(limits).length || Object.entries(limits).some(([provider, usd]) => !budgetProviders.includes(provider) ||
        (usd !== null && (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0 || usd > maxLimit)))) throw new Error("invalid_budget");
      return transaction(() => {
        const current = allBalances();
        for (const [provider, usd] of Object.entries(limits)) {
          const amount = usd === null ? null : Math.round(usd * microsPerDollar);
          const row = current[provider];
          if (amount !== null && row.reserved && amount < row.used + row.uncertain + row.reserved) throw new Error("budget_in_use");
          setLimit.run(amount, provider);
        }
        return snapshot();
      });
    },
    resetUsage() {
      return transaction((time) => {
        if (activeHold.get(...budgetProviders)) throw new Error("budget_in_use");
        archivePeriod.run(time, ...budgetProviders);
        clearUsage.run(...budgetProviders);
        return snapshot();
      });
    },
    reserveRun(runId, amounts) {
      return transaction((time) => {
        const current = allBalances();
        for (const [provider, amount] of Object.entries(amounts)) {
          if (free(current[provider]) < amount) throw new Error("api_budget_exhausted");
        }
        for (const [provider, amount] of Object.entries(amounts)) {
          addHold.run(runId + "/" + provider, provider, runId, amount, time + runLease, process.pid, ownerInstance, time);
        }
      });
    },
    reserveCall(provider, amount, runId, credit = 0) {
      return transaction((time) => {
        const row = allBalances()[provider];
        const runHold = runId ? runId + "/" + provider : null;
        const held = runHold && findHold.get(runHold);
        const availableCredit = Math.min(held?.amount ?? 0, credit);
        if (free(row) + availableCredit < amount) return null;
        if (availableCredit) reduceHold.run(availableCredit, time + runLease, runHold);
        const id = randomUUID();
        addHold.run(id, provider, null, amount, time + callLease, process.pid, ownerInstance, time);
        return id;
      });
    },
    settle(id, actual) {
      return transaction(() => {
        const held = findHold.get(id);
        if (!held) return;
        charge.run(actual ?? 0, actual === null ? held.amount : 0, held.provider);
        deleteHold.run(id);
      });
    },
    releaseRun: (id) => transaction(() => releaseRun.run(id)),
    close() { clearInterval(timer); db.close(); }
  };
}
