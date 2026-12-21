import { FACTORY_TOOLS_ENV } from "./harness/pi/tool-names.ts";

export const SESSION_PATH = "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin";
export const FACTORY_GIT_IDENTITY = { name: "Elephant Goldfish Factory", email: "factory@example.invalid" };

type Env = Record<string, string>;

// Built from explicit inputs only: nothing is copied from the operator's environment.
export function baseSessionEnv(home: string): Env {
  return {
    PATH: SESSION_PATH,
    HOME: home,
    GIT_AUTHOR_NAME: FACTORY_GIT_IDENTITY.name,
    GIT_AUTHOR_EMAIL: FACTORY_GIT_IDENTITY.email,
    GIT_COMMITTER_NAME: FACTORY_GIT_IDENTITY.name,
    GIT_COMMITTER_EMAIL: FACTORY_GIT_IDENTITY.email,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

export interface HermesEnvInput {
  emptyHome: string;
  hermesHome: string;
  pythonLibs: string;
  writeRoot: string;
  token: string;
}

export function hermesSessionEnv(input: HermesEnvInput): Env {
  return {
    ...baseSessionEnv(input.emptyHome),
    TERM: "dumb",
    HERMES_HOME: input.hermesHome,
    PYTHONPATH: input.pythonLibs,
    HERMES_WRITE_SAFE_ROOT: input.writeRoot,
    ANTHROPIC_TOKEN: input.token,
  };
}

export interface PiEnvInput {
  home: string;
  token: string;
  extraTools?: readonly string[];
}

export function piSessionEnv(input: PiEnvInput): Env {
  const env = { ...baseSessionEnv(input.home), ANTHROPIC_OAUTH_TOKEN: input.token };
  return input.extraTools?.length ? { ...env, [FACTORY_TOOLS_ENV]: input.extraTools.join(",") } : env;
}
