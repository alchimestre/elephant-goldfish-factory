// Usage: TYPESAFE_API_KEY=... node scripts/jev-live-call.ts
import assert from "node:assert/strict";
import { DECISION_POINTS } from "../src/decision-points.ts";
import { askJev } from "../src/jev.ts";

const CLEAR_NIT_STATE = [
  "TASK 3: Add a helper `doThing2` in src/export/escape.ts that doubles each double quote in a field.",
  "FINDING (plan reviewer, against task 3): The name `doThing2` does not say what the helper does. `escapeQuotes` would read better. The file and behaviour are correct.",
].join("\n\n");

const answer = await askJev(process.env.TYPESAFE_API_KEY, CLEAR_NIT_STATE, DECISION_POINTS.plan_finding);
assert.equal(answer.choice, "nit");
assert.ok(answer.confidence >= 0 && answer.confidence <= 1);
assert.ok(answer.inputTokens > 0);
console.log(JSON.stringify({ choice: answer.choice, confidence: answer.confidence, probabilities: answer.probabilities, inputTokens: answer.inputTokens, costUsd: answer.costUsd }));
