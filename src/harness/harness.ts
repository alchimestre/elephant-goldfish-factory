import type { ModelPin } from "../models.ts";

export type TurnStatus = "ok" | "failed" | "killed";

export interface TurnResult {
  status: TurnStatus;
  summary: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
  turns?: number;
  sessionId?: string;
  detail?: string;
}

export interface HarnessEvent {
  type: string;
  [field: string]: unknown;
}

export interface SendOptions {
  timeoutMs: number;
  maxCostUsd?: number;
  maxTurns?: number;
  onEvent?: (event: HarnessEvent) => void;
}

export interface SessionResume {
  sessionId: string;
  interrupted: boolean;
  spent: { costUsd: number; inputTokens: number; outputTokens: number };
}

export interface SessionSpec {
  worktree: string;
  pin: ModelPin;
  token: string;
  roleFile?: string;
  resume?: SessionResume;
}

export interface HarnessSession {
  send(prompt: string, options: SendOptions): Promise<TurnResult>;
  kill(): Promise<void>;
  close(): Promise<void>;
}

export interface Harness {
  start(spec: SessionSpec): HarnessSession;
}
