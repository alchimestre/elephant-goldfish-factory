import { existsSync } from "node:fs";
import { join } from "node:path";
import { defaultFactoryHome, REPO_ROOT } from "./paths.ts";

export interface FactoryEnv {
  home: string;
  anthropicToken: string;
  repos: string[];
  planUrl: string | undefined;
  planApiKey: string | undefined;
  jevApiKey: string | undefined;
  planAgentApiKey: string | undefined;
}

export function loadDotEnv(): void {
  const file = join(REPO_ROOT, ".env");
  if (existsSync(file)) process.loadEnvFile(file);
}

export function readFactoryEnv(env: NodeJS.ProcessEnv): FactoryEnv {
  const anthropicToken = env.FACTORY_ANTHROPIC_TOKEN;
  if (!anthropicToken) throw new Error("FACTORY_ANTHROPIC_TOKEN is not set (see .env.example)");
  return {
    home: env.FACTORY_HOME || defaultFactoryHome(),
    anthropicToken,
    repos: (env.FACTORY_REPOS ?? "").split(",").map((url) => url.trim()).filter(Boolean),
    planUrl: env.PLAN_URL || undefined,
    planApiKey: env.PLAN_API_KEY || undefined,
    jevApiKey: env.TYPESAFE_API_KEY || undefined,
    planAgentApiKey: env.PLAN_AGENT_API_KEY || undefined,
  };
}

export function assertRepoListed(repoUrl: string, listed: readonly string[]): void {
  if (!listed.includes(repoUrl)) throw new Error(`${repoUrl} is not listed in FACTORY_REPOS; the factory merges only to repositories the operator lists`);
}

export function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}
