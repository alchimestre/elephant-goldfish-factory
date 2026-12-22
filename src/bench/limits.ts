import { join } from "node:path";
import { MS_PER_SECOND } from "../limits.ts";
import { REPO_ROOT } from "../paths.ts";

export const IMPLEMENTER_TASKS = 20;
export const PLAN_REVIEW_DEFECTIVE_LISTS = 15;
export const PLAN_REVIEW_CLEAN_LISTS = 5;
export const CODE_REVIEW_DEFECTIVE_CHANGES = 15;
export const CODE_REVIEW_CLEAN_CHANGES = 5;
export const DRAFT_BATCH_MAX = 10;
export const DRAFT_REPLY_ATTEMPTS = 2;

export const BENCH_REPETITIONS = 3;
export const FIRST_REPETITION = 1;
export const PILOT_RUN_CAP_USD = 1;
export const BENCH_PARALLEL_CONFIGURATIONS = 4;

export const PASS_RATE_WINDOW = 0.1;
export const PLAN_CATCH_RATE_MIN = 0.8;
export const PLAN_CLEAN_FLAG_RATE_MAX = 0.2;
export const CODE_MISS_RATE_MAX = 0.05;
export const CODE_CLEAN_BLOCK_RATE_MAX = 0.15;
export const RATE_EPSILON = 1e-9;

export const CENTS_PER_USD = 100;
export const PERCENT = 100;
const PI_VERSION_TIMEOUT_SECONDS = 30;
export const PI_VERSION_TIMEOUT_MS = PI_VERSION_TIMEOUT_SECONDS * MS_PER_SECOND;

export const BENCH_DIR = join(REPO_ROOT, "bench");
export const TASK_SET_FILE = join(BENCH_DIR, "task-set.yaml");
export const PILOT_FILE = join(BENCH_DIR, "pilot.json");
export const RESULTS_FILE = join(BENCH_DIR, "results.md");
export const STAMP_FILE = join(BENCH_DIR, "stamp.json");
export const HIDDEN_TESTS_DIR = "test/hidden/";
