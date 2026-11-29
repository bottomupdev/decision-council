import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join, relative, sep, win32 } from "node:path";

export function windowsPowerShell(env) {
  const systemRoot = env.SystemRoot || env.WINDIR;
  if (!systemRoot || !/^[a-z]:[\\/]/i.test(systemRoot)) throw new Error("credential_storage_failed");
  return win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

const inside = (root, target) => {
  const path = relative(root, target);
  return !path || (path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path));
};

export async function gitExecutable(root, env = process.env, cwd = process.cwd()) {
  const excluded = [await realpath(root), await realpath(cwd)];
  const program = process.platform === "win32" ? "git.exe" : "git";
  for (const entry of (env.PATH ?? env.Path ?? "").split(delimiter)) {
    const directory = entry.trim().replace(/^"(.*)"$/, "$1");
    if (!isAbsolute(directory)) continue;
    try {
      const path = await realpath(join(directory, program));
      if (excluded.some((folder) => inside(folder, path)) || !(await stat(path)).isFile()) continue;
      await access(path, constants.X_OK);
      return path;
    } catch { /* Try the next absolute PATH entry. */ }
  }
  throw new Error("git_executable_unavailable");
}
