// Runs dashboard.fixture.ts with a given environment and says where it listens.

export interface Dashboard {
  url: string;
  stop: () => Promise<void>;
}

/** Only what is in `env` reaches the child: no inherited RW_*, no .env. */
export async function spawnDashboard(env: Record<string, string>): Promise<Dashboard> {
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", `${import.meta.dir}/dashboard.fixture.ts`],
    { env, stdin: "ignore", stdout: "pipe", stderr: "inherit" },
  );
  const { value } = await child.stdout.getReader().read();
  return {
    url: new TextDecoder().decode(value).trim(),
    stop: async () => {
      child.kill();
      await child.exited;
    },
  };
}
