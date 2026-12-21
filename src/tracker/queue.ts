import { log } from "../log.ts";
import { TrackerHttpError, type ClaimedRun, type TrackerApi } from "./api.ts";
import { HEARTBEAT_INTERVAL_MS } from "./constants.ts";
import { LEASE_LOST_STATUSES } from "./reporter.ts";

// An answer to a parked run goes first; every other request waits in the order it was claimed.
export function nextClaim(waiting: readonly ClaimedRun[], parkedIssueIds: ReadonlySet<number>): ClaimedRun | undefined {
  return waiting.find((run) => run.issueId !== null && parkedIssueIds.has(run.issueId)) ?? waiting[0];
}

// Claims the daemon holds before it starts them; each stays leased by a heartbeat until it is taken or dropped.
export class ClaimBacklog {
  #api: TrackerApi;
  #waiting: ClaimedRun[] = [];
  #timer: NodeJS.Timeout | undefined;

  constructor(api: TrackerApi) {
    this.#api = api;
  }

  get size(): number {
    return this.#waiting.length;
  }

  add(run: ClaimedRun): void {
    this.#waiting.push(run);
  }

  take(parkedIssueIds: ReadonlySet<number>): ClaimedRun | undefined {
    const run = nextClaim(this.#waiting, parkedIssueIds);
    if (run) this.#waiting = this.#waiting.filter((waiting) => waiting !== run);
    return run;
  }

  start(): void {
    this.#timer = setInterval(() => void this.#beat(), HEARTBEAT_INTERVAL_MS);
    this.#timer.unref();
  }

  async #beat(): Promise<void> {
    for (const run of [...this.#waiting]) {
      if (await this.#lost(run)) this.#waiting = this.#waiting.filter((waiting) => waiting !== run);
    }
  }

  async #lost(run: ClaimedRun): Promise<boolean> {
    try {
      return await this.#api.heartbeat(run.id, run.attempts);
    } catch (error) {
      log(`heartbeat of waiting agent run ${run.id} failed: ${(error as Error).message}`);
      return error instanceof TrackerHttpError && LEASE_LOST_STATUSES.includes(error.status);
    }
  }
}
