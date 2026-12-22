import assert from "node:assert/strict";
import { test } from "node:test";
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

test("an instruction without a description is refused", () => {
  assert.throws(() => requestText("Work in /app."), /no pull request description/);
});
