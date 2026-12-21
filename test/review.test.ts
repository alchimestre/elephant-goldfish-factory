import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { parseVerdict } from "../src/review.ts";

let worktree = "";

before(() => {
  worktree = mkdtempSync(join(tmpdir(), "egf-review-test-"));
  mkdirSync(join(worktree, "src"));
  writeFileSync(join(worktree, "src/a.ts"), "one\ntwo\nthree\n");
});

after(() => rmSync(worktree, { recursive: true, force: true }));

const reply = (checks: unknown) => `done\n\`\`\`json\n${JSON.stringify({ checks })}\n\`\`\``;

test("a verdict with real evidence for every check parses", () => {
  const checks = [
    { id: "AC-1", met: true, evidence: "src/a.ts:2 (the loop), src/a.ts:1-3" },
    { id: "AC-2", met: false, note: "no test" },
  ];
  assert.deepEqual(parseVerdict(reply(checks), ["AC-1", "AC-2"], worktree), checks);
});

test("evidence that does not exist is rejected", () => {
  const missingFile = reply([{ id: "AC-1", met: true, evidence: "src/b.ts:1" }]);
  assert.throws(() => parseVerdict(missingFile, ["AC-1"], worktree), /does not exist/);
  const pastEnd = reply([{ id: "AC-1", met: true, evidence: "src/a.ts:40" }]);
  assert.throws(() => parseVerdict(pastEnd, ["AC-1"], worktree), /has 4 lines/);
  const escaping = reply([{ id: "AC-1", met: true, evidence: "../x.ts:1" }]);
  assert.throws(() => parseVerdict(escaping, ["AC-1"], worktree), /repository-relative/);
});

test("a met check without evidence is rejected", () => {
  assert.throws(() => parseVerdict(reply([{ id: "AC-1", met: true }]), ["AC-1"], worktree), /without a file:line/);
});

test("an unmet check needs a note", () => {
  assert.throws(() => parseVerdict(reply([{ id: "AC-1", met: false }]), ["AC-1"], worktree), /without a note/);
});

test("missing, unknown and repeated checks are rejected", () => {
  const met = (id: string) => ({ id, met: true, evidence: "src/a.ts:1" });
  assert.throws(() => parseVerdict(reply([met("AC-1")]), ["AC-1", "AC-2"], worktree), /missing: AC-2/);
  assert.throws(() => parseVerdict(reply([met("AC-1"), met("AC-9")]), ["AC-1"], worktree), /unexpected or repeated: AC-9/);
  assert.throws(() => parseVerdict(reply([met("AC-1"), met("AC-1")]), ["AC-1"], worktree), /unexpected or repeated: AC-1/);
});

test("a reply without a json block is rejected", () => {
  assert.throws(() => parseVerdict("all good", ["AC-1"], worktree), /no fenced json block/);
});

test("evidence that points through a symlink is rejected", () => {
  symlinkSync("/etc/hosts", join(worktree, "src/hosts"));
  symlinkSync("/etc", join(worktree, "src/etc"));
  assert.throws(() => parseVerdict(reply([{ id: "AC-1", met: true, evidence: "src/hosts:1" }]), ["AC-1"], worktree), /not a regular file/);
  assert.throws(() => parseVerdict(reply([{ id: "AC-1", met: true, evidence: "src/etc/hosts:1" }]), ["AC-1"], worktree), /outside the repository/);
});
