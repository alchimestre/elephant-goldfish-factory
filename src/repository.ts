import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_PATH, parseFactoryConfig, type FactoryConfig } from "./config.ts";
import { git, type GitContext } from "./git.ts";
import { log } from "./log.ts";

const MAIN_BRANCH = "main";
const PAUSE_PUSH_ATTEMPTS = 3;
const PAUSE_COMMIT_MESSAGE = "factory: pause the repository, main is red";
const PAUSED_LINE = /^paused:[ \t]*[^\s#]+/m;

// A line edit, not a YAML rewrite, so the commit changes nothing but the flag.
export function withPausedFlag(configText: string, paused: boolean): string {
  const line = `paused: ${paused}`;
  if (PAUSED_LINE.test(configText)) return configText.replace(PAUSED_LINE, line);
  return `${configText}${configText.endsWith("\n") ? "" : "\n"}${line}\n`;
}

export function readRepositoryConfig(sshCommand: string, repoUrl: string): FactoryConfig {
  return withMainCheckout(sshCommand, repoUrl, (checkout) => parseFactoryConfig(readFileSync(join(checkout.cwd, CONFIG_PATH), "utf8")));
}

// Runs never write .factory/; only this trusted side does, from a clone of its own.
export function pauseRepository(sshCommand: string, repoUrl: string): void {
  for (let attempt = 1; attempt <= PAUSE_PUSH_ATTEMPTS; attempt += 1) {
    try {
      withMainCheckout(sshCommand, repoUrl, (checkout) => commitPause(checkout, repoUrl));
      return;
    } catch (error) {
      if (attempt === PAUSE_PUSH_ATTEMPTS) throw error;
      log(`pausing ${repoUrl} failed, trying again: ${(error as Error).message}`);
    }
  }
}

function commitPause(checkout: GitContext, repoUrl: string): void {
  const file = join(checkout.cwd, CONFIG_PATH);
  const text = readFileSync(file, "utf8");
  const paused = withPausedFlag(text, true);
  if (paused === text) return;
  writeFileSync(file, paused);
  git(checkout, ["add", "--", CONFIG_PATH]);
  git(checkout, ["commit", "--quiet", "-m", PAUSE_COMMIT_MESSAGE]);
  git(checkout, ["push", "--", repoUrl, "HEAD:refs/heads/main"], { network: true });
  log(`paused ${repoUrl}`);
}

function withMainCheckout<T>(sshCommand: string, repoUrl: string, body: (checkout: GitContext) => T): T {
  const scratch = mkdtempSync(join(tmpdir(), "egf-repo-"));
  try {
    git({ cwd: scratch, sshCommand }, ["clone", "--quiet", "--depth", "1", "--branch", MAIN_BRANCH, "--", repoUrl, "checkout"], { network: true });
    return body({ cwd: join(scratch, "checkout"), sshCommand });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
