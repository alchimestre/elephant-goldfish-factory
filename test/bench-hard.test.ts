import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { recipeFor } from "../src/bench/hard-recipes.ts";
import { requestText } from "../src/bench/hard.ts";

const instruction = (description: string) => `Work in /app.\n<pr_description>\n${description}\n</pr_description>\nConstraints`;

test("a request keeps only the pull request description, titled by its first real line", () => {
  const titles = {
    "# Title: Match authors\n\nBody": "Match authors",
    "## Title\n\nCollections refetch metadata\nBody": "Collections refetch metadata",
    "**Title:** Add seekbar support\nBody": "Add seekbar support",
    "# Password change lacks verification.\nBody": "Password change lacks verification.",
    "# Titles are lost\nBody": "Titles are lost",
  };
  for (const [description, title] of Object.entries(titles)) {
    assert.equal(requestText(instruction(description)), `# ${title}\n\nBody\n`);
  }
});

test("a repository too slow for a full run tests the changed files and the ones named after changed sources", (t) => {
  const repository = mkdtempSync(join(tmpdir(), "egf-recipe-"));
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repository });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "base");
  const selected = () => {
    const command = recipeFor("instance_element-hq__element-web-1").testCommand.replace("node /", "echo /");
    return execFileSync("sh", ["-c", command], { cwd: repository, encoding: "utf8" }).trim().split(" ").filter((word) => word.startsWith("test/"));
  };
  assert.deepEqual(selected(), []);
  for (const file of ["src/a/Source.tsx", "test/b/Changed-test.ts", "README.md"]) {
    mkdirSync(dirname(join(repository, file)), { recursive: true });
    writeFileSync(join(repository, file), "");
  }
  assert.deepEqual(selected(), ["test/a/Source-test", "test/b/Changed-test.ts"]);
});
test("an instruction without a description is refused", () => {
  assert.throws(() => requestText("Work in /app."), /no pull request description/);
});
