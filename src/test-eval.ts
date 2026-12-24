// Runs a snippet in a second process with a given environment, and returns what
// it logged. For settings config.ts reads once at import, which the suite has
// already done by the time a test could change them.

/** Imports resolve from src/. Only `env` reaches the child: no inherited RW_*, no .env. */
export function evalWithEnv(env: Record<string, string>, code: string): string {
  const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", code], {
    cwd: import.meta.dir,
    env,
    stdin: "ignore",
  });
  if (!child.success) throw new Error(child.stderr.toString());
  return child.stdout.toString().trim();
}
