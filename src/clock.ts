import type { StateStore } from "./run-state.ts";

const ELAPSED_KEY = "clock_elapsed_ms";
const MARK_KEY = "clock_mark_ms";

// Active run time, banked in run_state. Time between a process ending and the next one starting (parked, paused, dead) is never counted.
export class RunClock {
  #store: StateStore;
  #now: () => number;

  constructor(store: StateStore, now: () => number = Date.now) {
    this.#store = store;
    this.#now = now;
  }

  restart(): void {
    this.#store.set(MARK_KEY, String(this.#now()));
  }

  elapsedMs(): number {
    const now = this.#now();
    const mark = Number(this.#store.get(MARK_KEY) ?? now);
    const elapsed = Number(this.#store.get(ELAPSED_KEY) ?? 0) + (now - mark);
    this.#store.set(ELAPSED_KEY, String(elapsed));
    this.#store.set(MARK_KEY, String(now));
    return elapsed;
  }
}
