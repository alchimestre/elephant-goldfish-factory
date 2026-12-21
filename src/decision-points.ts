export interface DecisionPoint {
  instructions: string;
  criteria: Record<string, string>;
}

// Option order is the spec's order; the descriptions are the ones measured in the Jev spike and must stay mutually consistent.
export const DECISION_POINTS = {
  align_go: {
    instructions:
      "The input is a spec with the assumptions made while aligning it. Should the run proceed to planning, or give up and send the requester questions?",
    criteria: {
      proceed: "The spec settles what to build. The assumptions are reasonable defaults that do not change the outcome.",
      give_up_with_questions:
        "The spec leaves an open question whose answer changes what gets built, and no reasonable default covers it.",
    },
  },
  plan_finding: {
    instructions: "The input is one plan review finding and the task it names. Is the finding blocking or a nit?",
    criteria: {
      blocking: "Following the task as written would give wrong, incomplete or conflicting code, or conflict with the spec or another task.",
      nit: "Naming, wording or style. The task still produces the correct change without the fix.",
    },
  },
  task_failure: {
    instructions:
      "The input is an implementer task that failed its checks: ladder position, task, and failure output tail. What is the next step?",
    criteria: {
      continue: "The failure is a slip in the implementation that the same task can fix on retry.",
      re_plan: "The task list is wrong or incomplete, or the task depends on work that no task creates.",
      re_align: "The request or spec is unclear or contradicts itself or the failing behaviour, so no task list can fix it.",
    },
  },
  non_merge_route: {
    instructions: "The run did not merge. The input is the Evaluate report. Which route should the run take?",
    criteria: {
      give_up: "The run cannot be completed in any form, and no other route would help.",
      re_align: "The request or spec is wrong, unclear or contradictory, and the reviewers' findings show it.",
      re_plan: "The spec is right, but the task list misses work, leaves out a file or route, or splits the work wrongly.",
      rework: "The task list is right. The diff has specific defects that the reviewers named and that tasks can fix.",
    },
  },
} as const satisfies Record<string, DecisionPoint>;

export type DecisionPointId = keyof typeof DECISION_POINTS;
export type OptionOf<Point extends DecisionPointId> = Extract<keyof (typeof DECISION_POINTS)[Point]["criteria"], string>;

export function optionsOf<Point extends DecisionPointId>(point: Point): OptionOf<Point>[] {
  return Object.keys(DECISION_POINTS[point].criteria) as OptionOf<Point>[];
}
