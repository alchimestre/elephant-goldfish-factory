import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { modelsHash, staleReasons, type BenchStamp } from "../src/bench/stale.ts";

const STAMP: BenchStamp = { models_sha256: "aaa", pi_version: "1.10.0" };

test("a bench is current only while models.yaml and Pi match the recorded stamp", () => {
  assert.deepEqual(staleReasons(STAMP, { ...STAMP }), []);
  assert.match(staleReasons(STAMP, { ...STAMP, models_sha256: "bbb" }).join(), /models\.yaml changed/);
  assert.match(staleReasons(STAMP, { ...STAMP, pi_version: "1.11.0" }).join(), /Pi changed from 1\.10\.0 to 1\.11\.0/);
  assert.equal(staleReasons(STAMP, { models_sha256: "bbb", pi_version: "2" }).length, 2);
});

test("a bench that never ran is stale", () => {
  assert.equal(staleReasons(undefined, STAMP).length, 1);
});

test("the models hash follows the file's content", () => {
  const dir = mkdtempSync(join(tmpdir(), "egf-stale-test-"));
  try {
    const file = join(dir, "models.yaml");
    writeFileSync(file, "a: 1\n");
    const before = modelsHash(file);
    assert.equal(modelsHash(file), before);
    writeFileSync(file, "a: 2\n");
    assert.notEqual(modelsHash(file), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
