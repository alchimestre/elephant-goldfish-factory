import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunContext } from "../src/context.ts";
import { enter } from "../src/run.ts";
import { RunCanceledError } from "../src/tracker/reporter.ts";

test("a canceled run does not enter its next phase", () => {
  const phases: string[] = [];
  const context = {
    db: { updateRun: (_id: string, columns: { phase?: string }) => phases.push(columns.phase ?? "") },
    reporter: {
      assertNotCanceled() {
        throw new RunCanceledError();
      },
      phase: (phase: string) => phases.push(phase),
    },
  } as unknown as RunContext;
  assert.throws(() => enter(context, "plan"), RunCanceledError);
  assert.deepEqual(phases, []);
});
