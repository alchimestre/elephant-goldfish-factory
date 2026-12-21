import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  repo_url TEXT NOT NULL,
  request_key TEXT NOT NULL,
  request_title TEXT NOT NULL,
  status TEXT NOT NULL,
  phase TEXT NOT NULL,
  pid INTEGER NOT NULL,
  spec_path TEXT,
  elephant_session_id TEXT,
  merged_sha TEXT,
  message TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE TABLE IF NOT EXISTS steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id),
  phase TEXT NOT NULL,
  role TEXT NOT NULL,
  model TEXT,
  effort TEXT,
  attempt INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id),
  point TEXT NOT NULL,
  phase TEXT NOT NULL,
  options TEXT NOT NULL,
  jev_choice TEXT,
  jev_confidence REAL,
  jev_probabilities TEXT,
  jev_error TEXT,
  fallback INTEGER NOT NULL DEFAULT 0,
  elephant_choice TEXT,
  choice TEXT NOT NULL,
  source TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run_state (
  run_id TEXT NOT NULL REFERENCES runs(id),
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (run_id, key)
);

CREATE TABLE IF NOT EXISTS memory_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id),
  repo TEXT NOT NULL,
  file TEXT NOT NULL,
  source TEXT NOT NULL,
  diff TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

const STORED_RUN_COLUMNS = "SELECT id, repo_url AS repoUrl, status, pid, spec_path AS specPath";

export interface MemoryChangeRow {
  runId: string;
  repo: string;
  file: string;
  source: "operator" | "elephant";
  diff: string;
  content: string;
}

export interface RunRow {
  id: string;
  repoUrl: string;
  requestKey: string;
  requestTitle: string;
}

export interface StoredRun {
  id: string;
  repoUrl: string;
  status: string;
  pid: number;
  specPath: string | null;
}

export interface EndedRun {
  id: string;
  endedAt: string;
}

export interface ElephantUsage {
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
}

export interface StepRow {
  runId: string;
  phase: string;
  role: string;
  model?: string;
  effort?: string;
  attempt?: number;
  status: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  durationMs?: number;
  detail?: string;
}

export interface DecisionRow {
  runId: string;
  point: string;
  phase: string;
  options: readonly string[];
  jevChoice?: string;
  jevConfidence?: number;
  jevProbabilities?: Record<string, number>;
  jevError?: string;
  fallback: boolean;
  elephantChoice?: string;
  choice: string;
  source: string;
}

export type RunColumns = Partial<{
  status: string;
  phase: string;
  specPath: string;
  elephantSessionId: string;
  mergedSha: string;
  message: string;
  endedAt: string;
}>;

const RUN_COLUMN_NAMES: Record<keyof RunColumns, string> = {
  status: "status",
  phase: "phase",
  specPath: "spec_path",
  elephantSessionId: "elephant_session_id",
  mergedSha: "merged_sha",
  message: "message",
  endedAt: "ended_at",
};

export class FactoryDb {
  #db: DatabaseSync;
  #stepListener: ((step: StepRow) => void) | undefined;

  constructor(file: string) {
    this.#db = new DatabaseSync(file);
    this.#db.exec(SCHEMA);
  }

  createRun(run: RunRow): void {
    this.#db
      .prepare("INSERT INTO runs (id, repo_url, request_key, request_title, status, phase, pid, started_at) VALUES (?, ?, ?, ?, 'running', 'baseline', ?, ?)")
      .run(run.id, run.repoUrl, run.requestKey, run.requestTitle, process.pid, new Date().toISOString());
  }

  updateRun(id: string, columns: RunColumns): void {
    const entries = Object.entries(columns) as [keyof RunColumns, string][];
    if (entries.length === 0) return;
    const assignments = entries.map(([key]) => `${RUN_COLUMN_NAMES[key]} = ?`).join(", ");
    this.#db.prepare(`UPDATE runs SET ${assignments} WHERE id = ?`).run(...entries.map(([, value]) => value), id);
  }

  onStep(listener: (step: StepRow) => void): void {
    this.#stepListener = listener;
  }

  recordStep(step: StepRow): void {
    this.#db
      .prepare(
        "INSERT INTO steps (run_id, phase, role, model, effort, attempt, status, input_tokens, output_tokens, cost_usd, duration_ms, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        step.runId, step.phase, step.role, step.model ?? null, step.effort ?? null, step.attempt ?? 1, step.status,
        step.inputTokens ?? 0, step.outputTokens ?? 0, step.costUsd ?? 0, step.durationMs ?? 0, step.detail ?? null,
        new Date().toISOString(),
      );
    this.#stepListener?.(step);
  }

  recordDecision(row: DecisionRow): void {
    this.#db
      .prepare(
        "INSERT INTO decisions (run_id, point, phase, options, jev_choice, jev_confidence, jev_probabilities, jev_error, fallback, elephant_choice, choice, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        row.runId, row.point, row.phase, JSON.stringify(row.options), row.jevChoice ?? null, row.jevConfidence ?? null,
        row.jevProbabilities ? JSON.stringify(row.jevProbabilities) : null, row.jevError ?? null, row.fallback ? 1 : 0,
        row.elephantChoice ?? null, row.choice, row.source, new Date().toISOString(),
      );
  }

  getRun(id: string): StoredRun | undefined {
    const row = this.#db.prepare(`${STORED_RUN_COLUMNS} FROM runs WHERE id = ?`).get(id);
    return row as StoredRun | undefined;
  }

  runsWithStatus(status: "running" | "parked"): StoredRun[] {
    return this.#db.prepare(`${STORED_RUN_COLUMNS} FROM runs WHERE status = ? ORDER BY started_at, id`).all(status) as unknown as StoredRun[];
  }

  runsEndedBefore(cutoff: string): EndedRun[] {
    return this.#db.prepare("SELECT id, ended_at AS endedAt FROM runs WHERE ended_at IS NOT NULL AND ended_at < ?").all(cutoff) as unknown as EndedRun[];
  }

  // Compare-and-set, so two resumers that both saw the old process dead, or the run paused, cannot both take the run over.
  takeOverRun(id: string, deadPid: number, newPid: number): boolean {
    const result = this.#db.prepare("UPDATE runs SET pid = ?, status = 'running' WHERE id = ? AND pid = ? AND status IN ('running', 'parked')").run(newPid, id, deadPid);
    return result.changes === 1;
  }

  transaction(body: () => void): void {
    this.#db.exec("BEGIN");
    try {
      body();
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  getState(runId: string, key: string): string | undefined {
    const row = this.#db.prepare("SELECT value FROM run_state WHERE run_id = ? AND key = ?").get(runId, key) as { value: string } | undefined;
    return row?.value;
  }

  setState(runId: string, key: string, value: string): void {
    this.#db.prepare("INSERT OR REPLACE INTO run_state (run_id, key, value) VALUES (?, ?, ?)").run(runId, key, value);
  }

  deleteState(runId: string, key: string): void {
    this.#db.prepare("DELETE FROM run_state WHERE run_id = ? AND key = ?").run(runId, key);
  }

  stateKeys(runId: string, prefix: string): string[] {
    const rows = this.#db.prepare("SELECT key FROM run_state WHERE run_id = ? AND substr(key, 1, ?) = ?").all(runId, prefix.length, prefix) as { key: string }[];
    return rows.map((row) => row.key);
  }

  elephantUsage(runId: string): ElephantUsage {
    const row = this.#db
      .prepare("SELECT COALESCE(SUM(cost_usd), 0) AS costUsd, COALESCE(SUM(input_tokens), 0) AS inputTokens, COALESCE(SUM(output_tokens), 0) AS outputTokens FROM steps WHERE run_id = ? AND role = 'elephant'")
      .get(runId);
    return row as unknown as ElephantUsage;
  }

  elephantSessionId(runId: string): string | undefined {
    const row = this.#db.prepare("SELECT elephant_session_id AS id FROM runs WHERE id = ?").get(runId) as { id: string | null } | undefined;
    return row?.id ?? undefined;
  }

  lastMemoryContent(repo: string, file: string): string | undefined {
    const row = this.#db.prepare("SELECT content FROM memory_changes WHERE repo = ? AND file = ? ORDER BY id DESC LIMIT 1").get(repo, file) as
      | { content: string }
      | undefined;
    return row?.content;
  }

  recordMemoryChange(change: MemoryChangeRow): void {
    this.#db
      .prepare("INSERT INTO memory_changes (run_id, repo, file, source, diff, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(change.runId, change.repo, change.file, change.source, change.diff, change.content, new Date().toISOString());
  }

  runCostUsd(runId: string): number {
    const row = this.#db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS total FROM steps WHERE run_id = ?").get(runId) as { total: number };
    return row.total;
  }

  close(): void {
    this.#db.close();
  }
}
