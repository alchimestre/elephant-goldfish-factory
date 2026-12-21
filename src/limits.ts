const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60 * MS_PER_SECOND;

export const KILL_GRACE_MS = 3 * MS_PER_SECOND;
export const ELEPHANT_TURN_TIMEOUT_MS = 15 * MS_PER_MINUTE;
export const IMPLEMENTER_TIMEOUT_MS = 10 * MS_PER_MINUTE;
export const REVIEWER_TIMEOUT_MS = 5 * MS_PER_MINUTE;
export const INSTALL_TIMEOUT_MS = 10 * MS_PER_MINUTE;
export const TEST_TIMEOUT_MS = 5 * MS_PER_MINUTE;
export const IMAGE_PULL_TIMEOUT_MS = 10 * MS_PER_MINUTE;
export const GIT_NETWORK_TIMEOUT_MS = 2 * MS_PER_MINUTE;
export const GIT_LOCAL_TIMEOUT_MS = 30 * MS_PER_SECOND;
export const TRACKER_TIMEOUT_MS = 30 * MS_PER_SECOND;
export const JEV_TIMEOUT_MS = MS_PER_MINUTE;

export const IMPLEMENTER_ATTEMPTS = 2;
export const PLAN_REPLY_ATTEMPTS = 2;
export const ELEPHANT_CHOICE_ATTEMPTS = 2;

export const JEV_CONFIDENCE_FLOOR = 0.7;
export const DECISION_STATE_MAX_TOKENS = 16_000;
export const ESTIMATED_CHARS_PER_TOKEN = 3;
export const MEMORY_REPLY_ATTEMPTS = 2;
export const PLAN_REVIEW_ROUNDS = 2;
export const CODE_REVIEWERS = 3;
export const REVIEWER_ATTEMPTS = 2;
export const REVIEW_DIFF_MAX_CHARS = 60_000;

export const CONTAINER_PIDS_LIMIT = 512;
export const CONTAINER_CPUS = "2";
export const CONTAINER_MEMORY = "2g";

export const TOKENS_PER_K = 1000;
export const LESSONS_CAP_TOKENS = 16 * TOKENS_PER_K;
export const CODEBASE_MAP_CAP_TOKENS = 4 * TOKENS_PER_K;
export const CHARS_PER_TOKEN = 4;

export const FAILURE_TAIL_CHARS = 4000;
export const SLUG_MAX_LENGTH = 40;
export const RUN_ID_SUFFIX_BYTES = 3;

export const DEFAULT_DIFF_CAP_LINES = 400;
export const DEFAULT_RUN_BUDGET_USD = 10;
export const DEFAULT_SPEC_DIR = "docs/specs";
