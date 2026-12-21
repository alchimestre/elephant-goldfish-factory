import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFactoryConfig } from "../src/config.ts";

const REQUIRED = `
tracker_project: EGF
test_command: npm test
sandbox_image: node:26-bookworm-slim
test_globs: ["test/**/*.test.ts"]
`;

test("a config with the required fields takes the documented defaults", () => {
  const config = parseFactoryConfig(REQUIRED);
  assert.equal(config.spec_dir, "docs/specs");
  assert.equal(config.diff_cap_lines, 400);
  assert.equal(config.run_budget_usd, 10);
  assert.equal(config.align_gate, false);
  assert.equal(config.paused, false);
  assert.deepEqual(config.manifest_paths, []);
  assert.equal(config.install_command, undefined);
});

test("a missing required field is named in the error", () => {
  assert.throws(() => parseFactoryConfig("tracker_project: EGF\ntest_command: npm test\n"), /sandbox_image/);
});

test("an unknown field is rejected", () => {
  assert.throws(() => parseFactoryConfig(`${REQUIRED}surprise: true\n`), /surprise/);
});

test("a field of the wrong type is rejected", () => {
  assert.throws(() => parseFactoryConfig(`${REQUIRED}diff_cap_lines: lots\n`), /diff_cap_lines/);
});

test("paths that leave the repository are rejected", () => {
  assert.throws(() => parseFactoryConfig(`${REQUIRED}manifest_paths: ["/etc/passwd"]\n`), /manifest_paths/);
  assert.throws(() => parseFactoryConfig(`${REQUIRED}spec_dir: ../outside\n`), /spec_dir/);
});

test("an empty test glob list is rejected", () => {
  assert.throws(() => parseFactoryConfig(REQUIRED.replace('["test/**/*.test.ts"]', "[]")), /test_globs/);
});
