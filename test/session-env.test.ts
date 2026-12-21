import assert from "node:assert/strict";
import { test } from "node:test";
import { startProcess } from "../src/process.ts";
import { hermesSandboxProfile } from "../src/harness/hermes.ts";
import { hermesSessionEnv, piSessionEnv } from "../src/session-env.ts";

const OPERATOR_VARIABLES = [
  "PLAN_API_KEY",
  "PLAN_URL",
  "SSH_AUTH_SOCK",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "GITHUB_TOKEN",
  "AWS_SECRET_ACCESS_KEY",
  "GIT_SSH_COMMAND",
  "FACTORY_ANTHROPIC_TOKEN",
];
const LEAK_SENTINEL = "operator-secret-sentinel";
const FACTORY_TOKEN = "factory-token-value";

function poisonOperatorEnvironment(): () => void {
  const saved = OPERATOR_VARIABLES.map((name) => [name, process.env[name]] as const);
  OPERATOR_VARIABLES.forEach((name) => (process.env[name] = LEAK_SENTINEL));
  return () => saved.forEach(([name, value]) => (value === undefined ? delete process.env[name] : (process.env[name] = value)));
}

function withOperatorEnvironment(body: () => void): void {
  const restore = poisonOperatorEnvironment();
  try {
    body();
  } finally {
    restore();
  }
}

const HERMES_INPUT = { emptyHome: "/run/home-empty", hermesHome: "/run/hermes", pythonLibs: "/factory/pylibs", writeRoot: "/run/worktree", token: FACTORY_TOKEN };

test("the Hermes session environment holds exactly the allowlist and no operator variable", () => {
  withOperatorEnvironment(() => {
    const env = hermesSessionEnv(HERMES_INPUT);
    assert.deepEqual(Object.keys(env).sort(), [
      "ANTHROPIC_TOKEN", "GIT_AUTHOR_EMAIL", "GIT_AUTHOR_NAME", "GIT_COMMITTER_EMAIL", "GIT_COMMITTER_NAME",
      "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "HERMES_HOME", "HERMES_WRITE_SAFE_ROOT", "HOME", "PATH", "PYTHONPATH", "TERM",
    ]);
    assert.ok(!Object.values(env).includes(LEAK_SENTINEL));
    assert.equal(env.ANTHROPIC_TOKEN, FACTORY_TOKEN);
    assert.equal(env.HOME, HERMES_INPUT.emptyHome);
  });
});

test("the Pi session environment passes the token only as ANTHROPIC_OAUTH_TOKEN", () => {
  withOperatorEnvironment(() => {
    const env = piSessionEnv({ home: "/home/operator", token: FACTORY_TOKEN });
    assert.deepEqual(Object.keys(env).sort(), [
      "ANTHROPIC_OAUTH_TOKEN", "GIT_AUTHOR_EMAIL", "GIT_AUTHOR_NAME", "GIT_COMMITTER_EMAIL", "GIT_COMMITTER_NAME",
      "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "HOME", "PATH",
    ]);
    assert.ok(!Object.values(env).includes(LEAK_SENTINEL));
    assert.equal(env.ANTHROPIC_OAUTH_TOKEN, FACTORY_TOKEN);
  });
});

test("the Hermes sandbox profile denies the operator's home and other processes' information", () => {
  const profile = hermesSandboxProfile({ operatorHome: "/home/operator", readable: ["/run/hermes"], writable: ["/run/worktree"], readOnly: ["/run/worktree/.git"] });
  assert.match(profile, /\(deny file-read-data \(subpath "\/home\/operator"\)\)/);
  assert.match(profile, /\(deny process-info\* \(target others\)\)/);
  assert.ok(profile.indexOf("deny file-read-data") < profile.indexOf('allow file-read-data (subpath "/run/hermes")'));
});

test("a spawned session sees only the built environment even when the operator's is poisoned", async () => {
  const env = piSessionEnv({ home: "/home/operator", token: FACTORY_TOKEN });
  const restore = poisonOperatorEnvironment();
  try {
    const result = await startProcess("/usr/bin/env", [], { env, timeoutMs: 5000 }).result;
    const names = result.stdout.split("\n").filter(Boolean).map((line) => line.split("=")[0] ?? "");
    assert.deepEqual(names.filter((name) => OPERATOR_VARIABLES.includes(name)), []);
    assert.ok(names.includes("ANTHROPIC_OAUTH_TOKEN"));
  } finally {
    restore();
  }
});

test("the Hermes profile makes .git read-only after the worktree is writable, and escapes quotes in paths", () => {
  const profile = hermesSandboxProfile({ operatorHome: "/home/op", readable: [], writable: ["/run/wt"], readOnly: ['/run/wt/.git', '/odd"path'] });
  assert.ok(profile.indexOf('(allow file-write* (subpath "/run/wt"))') < profile.indexOf('(deny file-write* (subpath "/run/wt/.git") (subpath "/odd\\"path"))'));
});
