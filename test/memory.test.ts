import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { FactoryDb } from "../src/db.ts";
import { MEMORY_CHARS_PER_TOKEN, CODEBASE_MAP_CAP_TOKENS, LESSONS_CAP_TOKENS } from "../src/limits.ts";
import { finishElephant, formatMemoryForPrompt, parseMemoryReply, readMemory, recordOperatorEdits, writeMemory, type MemoryLocation } from "../src/memory.ts";

let root: string;
let dbFile: string;
let db: FactoryDb;
let runCount = 0;

before(() => {
  root = mkdtempSync(join(tmpdir(), "egf-memory-"));
  dbFile = join(root, "factory.sqlite");
  db = new FactoryDb(dbFile);
});

after(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

function freshLocation(): MemoryLocation {
  runCount += 1;
  const runId = `run-${runCount}`;
  db.createRun({ id: runId, repoUrl: `git@example.com:o/repo-${runCount}.git`, requestKey: "K-1", requestTitle: "t" });
  const dir = join(root, "repos", `repo-${runCount}`);
  mkdirSync(dir, { recursive: true });
  return { db, runId, repo: `repo-${runCount}`, dir };
}

function changes(location: MemoryLocation): { file: string; source: string; diff: string; run_id: string }[] {
  const reader = new DatabaseSync(dbFile, { readOnly: true });
  try {
    return reader.prepare("SELECT file, source, diff, run_id FROM memory_changes WHERE repo = ? ORDER BY id").all(location.repo) as never;
  } finally {
    reader.close();
  }
}

const reply = (lessons: string, map: string) => `<lessons.md>\n${lessons}\n</lessons.md>\n\n<codebase-map.md>\n${map}\n</codebase-map.md>\n`;

test("a reply within both caps parses to the file contents", () => {
  assert.deepEqual(parseMemoryReply(reply("# Lessons\n- one", "# Map")), { "lessons.md": "# Lessons\n- one\n", "codebase-map.md": "# Map\n" });
});

test("a reply over a cap names the file and is rejected", () => {
  const oversize = "x".repeat(CODEBASE_MAP_CAP_TOKENS * MEMORY_CHARS_PER_TOKEN + 1);
  assert.throws(() => parseMemoryReply(reply("ok", oversize)), /codebase-map\.md: about \d+ tokens, over the 4000 token cap/);
  const oversizeLessons = "x".repeat(LESSONS_CAP_TOKENS * MEMORY_CHARS_PER_TOKEN + 1);
  assert.throws(() => parseMemoryReply(reply(oversizeLessons, "ok")), /lessons\.md: .*16000 token cap/);
});

test("a reply at exactly the cap passes", () => {
  const atCap = "x".repeat(CODEBASE_MAP_CAP_TOKENS * MEMORY_CHARS_PER_TOKEN);
  assert.equal(parseMemoryReply(reply("ok", atCap))["codebase-map.md"].trim(), atCap);
});

test("a reply missing a file is rejected", () => {
  assert.throws(() => parseMemoryReply("<lessons.md>\nonly\n</lessons.md>"), /codebase-map\.md: no <codebase-map\.md> block/);
});

test("the elephant's write is recorded with a diff and read back", () => {
  const location = freshLocation();
  writeMemory(location, { "lessons.md": "a\nb\n", "codebase-map.md": "" });
  writeMemory(location, { "lessons.md": "a\nc\n", "codebase-map.md": "" });
  assert.equal(readFileSync(join(location.dir, "lessons.md"), "utf8"), "a\nc\n");
  assert.deepEqual(
    changes(location).map(({ file, source, diff }) => [file, source, diff]),
    [
      ["lessons.md", "elephant", "@@ -1 +1 @@\n+a\n+b"],
      ["lessons.md", "elephant", "@@ -2 +2 @@\n-b\n+c"],
    ],
  );
});

test("an operator edit is recorded once at the next run start", () => {
  const location = freshLocation();
  writeMemory(location, { "lessons.md": "keep\n", "codebase-map.md": "map\n" });
  writeFileSync(join(location.dir, "lessons.md"), "keep\noperator note\n");
  recordOperatorEdits(location);
  recordOperatorEdits(location);
  const operator = changes(location).filter((change) => change.source === "operator");
  assert.equal(operator.length, 1);
  assert.equal(operator[0]?.file, "lessons.md");
  assert.match(operator[0]!.diff, /\+operator note/);
});

test("an operator edit made during the run is recorded before the elephant overwrites it", () => {
  const location = freshLocation();
  writeMemory(location, { "lessons.md": "one\n", "codebase-map.md": "" });
  writeFileSync(join(location.dir, "lessons.md"), "one\nhand written\n");
  writeMemory(location, { "lessons.md": "one\nhand written\nlearned\n", "codebase-map.md": "" });
  const sources = changes(location).map((change) => change.source);
  assert.deepEqual(sources, ["elephant", "operator", "elephant"]);
});

test("files nobody edited record nothing", () => {
  const location = freshLocation();
  recordOperatorEdits(location);
  assert.deepEqual(changes(location), []);
});

test("memory read into the prompt marks empty files", () => {
  const location = freshLocation();
  writeFileSync(join(location.dir, "lessons.md"), "use node:test\n");
  const prompt = formatMemoryForPrompt(readMemory(location.dir));
  assert.match(prompt, /<lessons\.md>\nuse node:test\n<\/lessons\.md>/);
  assert.match(prompt, /<codebase-map\.md>\n\(empty\)\n<\/codebase-map\.md>/);
});

test("a memory update that throws after the merge is logged and the session is still closed", async () => {
  const location = freshLocation();
  db.updateRun(location.runId, { elephantSessionId: "session-1" });
  let closed = false;
  const elephant = {
    send: async () => {
      throw new Error("elephant gone");
    },
    kill: async () => {},
    close: async () => {
      closed = true;
    },
  };
  await finishElephant({ id: location.runId, db } as never, elephant, "merged");
  assert.equal(closed, true);
});
