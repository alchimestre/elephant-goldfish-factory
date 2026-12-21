import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { CONFIG_PATH, parseFactoryConfig, type FactoryConfig } from "../config.ts";
import type { FactoryEnv } from "../env.ts";
import { deployKeySshCommand, git, headSha } from "../git.ts";
import { deployKeyPath } from "../run.ts";

export interface Fixture {
  dir: string;
  commit: string;
  config: FactoryConfig;
}

export function benchHome(env: FactoryEnv): string {
  return join(env.home, "bench");
}

// Without a commit the clone stays on the repository's current main.
export function checkoutFixture(env: FactoryEnv, repoUrl: string, dir: string, commit?: string): Fixture {
  rmSync(dir, { recursive: true, force: true });
  const sshCommand = deployKeySshCommand(deployKeyPath(env.home, repoUrl));
  git({ cwd: dirname(dir), sshCommand }, ["clone", "--quiet", "--no-hardlinks", "--", repoUrl, dir], { network: true });
  const clone = { cwd: dir, sshCommand };
  if (commit) git(clone, ["checkout", "--quiet", commit]);
  const config = parseFactoryConfig(readFileSync(join(dir, CONFIG_PATH), "utf8"));
  return { dir, commit: headSha(clone), config };
}
