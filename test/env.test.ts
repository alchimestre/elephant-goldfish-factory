import assert from "node:assert/strict";
import { test } from "node:test";
import { dockerCliEnv } from "../src/container.ts";
import { assertRepoListed, readFactoryEnv } from "../src/env.ts";

const REPO = "git@github.com:org/listed.git";

test("FACTORY_REPOS is a comma-separated list", () => {
  const env = readFactoryEnv({ FACTORY_ANTHROPIC_TOKEN: "t", FACTORY_REPOS: ` ${REPO} , git@github.com:org/other.git,` });
  assert.deepEqual(env.repos, [REPO, "git@github.com:org/other.git"]);
});

test("a repository outside FACTORY_REPOS is refused, and an unset list refuses everything", () => {
  assert.doesNotThrow(() => assertRepoListed(REPO, [REPO]));
  assert.throws(() => assertRepoListed("git@github.com:org/unlisted.git", [REPO]), /not listed in FACTORY_REPOS/);
  assert.throws(() => assertRepoListed(REPO, readFactoryEnv({ FACTORY_ANTHROPIC_TOKEN: "t" }).repos), /not listed/);
});

test("the docker CLI gets only the variables it needs", () => {
  const env = dockerCliEnv({ PATH: "/bin", HOME: "/h", DOCKER_HOST: "unix:///d.sock", FACTORY_ANTHROPIC_TOKEN: "x", PLAN_API_KEY: "y", SSH_AUTH_SOCK: "z" });
  assert.deepEqual(Object.keys(env).sort(), ["DOCKER_HOST", "HOME", "PATH"]);
});
