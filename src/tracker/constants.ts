import { MS_PER_HOUR, MS_PER_SECOND } from "../limits.ts";

export const CLAIM_POLL_INTERVAL_MS = 5 * MS_PER_SECOND;
export const HEARTBEAT_INTERVAL_MS = 60 * MS_PER_SECOND;
export const PAUSE_POLL_INTERVAL_MS = 60 * MS_PER_SECOND;
export const RUN_PROCESS_TIMEOUT_MS = 3 * MS_PER_HOUR;
export const PARKED_POLL_INTERVAL_MS = 30 * MS_PER_SECOND;
export const CLAIM_BACKLOG_LIMIT = 10;
export const FEED_PAGE_SIZE = 100;

export const MAX_MESSAGE_DELTA_CHARS = 12000;
export const MAX_TOOL_ARGS_CHARS = 32000;
export const MAX_TOOL_RESULT_CHARS = 32000;
export const MAX_COMMENT_CHARS = 50000;
export const STEP_DETAIL_CHARS = 2000;

export const CANCELED_EXIT_CODE = 3;
export const COST_DECIMALS = 2;
