import { DatabaseSync } from "node:sqlite";

export interface UsageTotals {
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
}

export const NO_USAGE: UsageTotals = { costUsd: 0, inputTokens: 0, outputTokens: 0 };

const TOTALS_QUERY = `
SELECT COALESCE(SUM(estimated_cost_usd), 0) AS cost,
       COALESCE(SUM(input_tokens + cache_read_tokens + cache_write_tokens), 0) AS input,
       COALESCE(SUM(output_tokens), 0) AS output
FROM sessions`;

// The session store holds the running total, including a turn whose client was killed before it wrote a usage file.
export function readSessionTotals(stateDb: string): UsageTotals | undefined {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(stateDb, { readOnly: true });
    const row = db.prepare(TOTALS_QUERY).get();
    return { costUsd: Number(row?.cost), inputTokens: Number(row?.input), outputTokens: Number(row?.output) };
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

export function usageDelta(current: UsageTotals, previous: UsageTotals): UsageTotals {
  return {
    costUsd: current.costUsd - previous.costUsd,
    inputTokens: current.inputTokens - previous.inputTokens,
    outputTokens: current.outputTokens - previous.outputTokens,
  };
}
