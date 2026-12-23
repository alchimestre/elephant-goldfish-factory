# Elephant-Goldfish Factory v1 design

The factory takes a plain-language request filed in the tracker and delivers one commit merged to a target repository's main branch, with no human review. A long-context elephant designs and plans each change; fresh-context goldfish implement and review it; the TypeSafe Jev decision model routes the run's closed-choice branches.

Terms follow [`GLOSSARY.md`](../GLOSSARY.md).

## Overview

```mermaid
flowchart LR
  T[Tracker] -- delegate to factory user --> D[Daemon]
  D -- one at a time --> R[Run process]
  R --> E[Elephant: resumed Hermes session]
  R --> G[Goldfish: pi -p processes]
  R --> J[Jev]
  R --> S[(factory.sqlite)]
  E --> W[Run worktree]
  G --> W
  G -- factory test / lint / typecheck --> C[Run container]
  C --> W
  R -- events, status, reports --> T
  R -- fast-forward merge --> M[Target repository main]
```

| Component | Responsibility |
|---|---|
| Daemon | Long-lived local process on the factory machine, started by the operator. Claims requests from the tracker, starts one run process at a time, watches and type-checks extensions. |
| Run process | Child process executing one run with the extensions loaded at its start. Owns run state, metering and every tracker post. |
| Elephant | One Hermes session per run, continued with `--resume`: Align, Plan, rework tasks, Jev fallback, elephant memory. Never writes code. |
| Implementer | Goldfish that completes one task. |
| Plan reviewer, code reviewer | Goldfish that review a task list or a finished change. |
| Jev | Answers the run's decision points. Never decides a merge. |
| Run container | Docker container that runs tests, lint and type-check with no network. |

v1 runs one run at a time and one task at a time. The factory repository and target repositories are hosted on GitHub.

## Run lifecycle

```mermaid
stateDiagram-v2
  [*] --> Queued
  Queued --> Baseline
  Baseline --> Align: new run
  Baseline --> Plan: approved run, main green
  Baseline --> Evaluate: main green, the failure is the run's
  Baseline --> Paused: main red
  Baseline --> GiveUp: config or image check failed
  Paused --> Baseline: repository resumed
  Align --> SpecReview: gate on
  SpecReview --> Align: revision requested
  SpecReview --> Baseline: approved
  Align --> Plan: gate off
  Plan --> Implement
  Implement --> Implement: next task
  Implement --> Plan: re-plan
  Implement --> Align: re-align
  Implement --> Evaluate: all tasks passed
  Evaluate --> Merge: code decides merge
  Evaluate --> Baseline: rebased suite red
  Evaluate --> Implement: rework
  Evaluate --> Plan: re-plan
  Evaluate --> Align: re-align
  Merge --> [*]
  Align --> GiveUp
  Plan --> GiveUp
  Implement --> GiveUp
  Evaluate --> GiveUp
  Merge --> GiveUp: rebase redo cap spent
  SpecReview --> GiveUp: rounds spent
  SpecReview --> Ended: rejected
  Ended --> [*]
  GiveUp --> [*]
```

- **Baseline**: before Align, the run validates the factory config, pulls the sandbox image and runs the test command on the latest main in the run container. A config or image failure gives the run up. The baseline check runs again when a parked run resumes, and on main when the rebased suite is red at Evaluate.
- **Paused**: a red main pauses the repository. The run stops, keeps its state and frees the run slot; its clock is stopped. When the repository is resumed, the baseline check runs again; once it passes, the run continues from the state it left.
- **SpecReview**: the run is parked: it pushes the run branch, assigns the issue to the requester, frees the run slot, stops its clock and closes the elephant session.
- **GiveUp**: no merge. The issue moves to Needs human with a give-up post; the branch is pushed and kept.
- **Ended**: a rejected spec or a cancelled agent run ends the run with a one-line post. The issue stays where it was put; the branch is pushed and kept. A cancel can arrive in any state; those edges are not drawn.

## Phase contracts

| Phase | Runs it | Reads | Writes | Ends when |
|---|---|---|---|---|
| Align | Elephant | Request, issue comments, target repository, elephant memory | Spec at `<spec dir>/<issue-key>-<slug>.md` on the run branch | Spec written (and approved when the Align gate is on), or give-up with questions |
| Plan | Elephant; one plan reviewer | Spec, target repository | Task list, kept with the run, never committed | Blocking review findings fixed |
| Implement | One implementer per task, in order | Its task and the files the task lists | One commit per passed task on the run branch | Every task passed |
| Evaluate | Run process code checks; three code reviewers | Spec, diff rebased onto main, test logs | Evaluate report on the issue | Code decides merge, or Jev routes the run |

### Align

- The elephant writes the spec with its assumptions listed and numbered acceptance checks (`AC-1`, `AC-2`, ...).
- Decision point: proceed, or give up and post the questions it needs answered.
- A request with no testable acceptance check gives up at Align: v1 merges nothing without a test.
- On a rerun the elephant reads the issue's comments, including answers and the earlier give-up reason.

### Plan

- Each task lists the files it may touch, the acceptance check IDs it covers and the tests it adds or changes.
- The elephant estimates the diff; an estimate over the diff cap gives up, asking for the request to be split.
- One plan reviewer checks the task list against the spec for gaps and file conflicts. Jev classifies each finding blocking or nit; the elephant fixes blocking findings. The fixed task list is reviewed once more; blocking findings that remain give the run up.

### Implement

- An implementer is given only its task and listed files, and runs `factory test`, `factory lint` and `factory typecheck` against the run container. It can still read any file in the worktree; only its changes are checked.
- A task passes when the full suite is green in the run container and the tests it names exist. The run process runs the suite itself after the session ends.
- An attempt fails when the suite is red, a named test is missing, the session hits its turn, cost or time limit, or it changes a file outside the task's list. A lockfile rewritten by the dependency install is allowed when the task lists the manifest.
- A failed attempt is reset to the last commit. The next attempt gets the failure output and a summary of what was tried.
- After each task the running diff total is checked against the diff cap; a breach gives up, asking for the request to be split.

### Evaluate

See [Evaluate and merge](#evaluate-and-merge).

## Roles, models and harness

| Role | Model | Effort | Harness | Session |
|---|---|---|---|---|
| Elephant | Opus 5.5 | high | Hermes Agent | One per run, one `hermes -z --resume <session-id>` call per phase step; nothing held open while parked |
| Implementer | Haiku 5.5 until the goldfish bench reports | low | Pi | One process per attempt |
| Plan reviewer | Haiku 5.5 until the goldfish bench reports | low | Pi | One process per review |
| Code reviewer | Haiku 5.5 until the goldfish bench reports | low | Pi | Three per Evaluate |
| Escalation | Sonnet 5.5 | low | Pi | One attempt per task |

- Both harnesses use the operator's Claude subscription over OAuth through one long-lived factory token from `claude setup-token`; the factory holds no Anthropic API key. Hermes takes it as `ANTHROPIC_TOKEN`, Pi as `ANTHROPIC_OAUTH_TOKEN`.
- Exact model IDs and efforts live in one `models.yaml` in the factory repository. Changing it reruns the goldfish bench.
- Every harness sits behind one interface: start a session, send a prompt, stream events, read the result (status, summary, cost), kill. v1 has two adapters, each pinned in the factory repository: Hermes Agent for the elephant and Pi (`pi -p --mode json`) for goldfish.
- Hermes needs the `anthropic` Python SDK, pinned at 0.87.0 and supplied through `PYTHONPATH`; its Homebrew build does not ship it.
- Role sessions never load the operator's configuration:

| Setting | Elephant on Hermes | Goldfish on Pi |
|---|---|---|
| Model and effort | `-m`, `--reasoning` from `models.yaml` | `--model` (always passed: Pi's default is not the pinned model), `--thinking` |
| Configuration | A fresh `HERMES_HOME` per run, an empty `HOME`, `--safe-mode` | A factory `--agent-dir` holding no `AGENTS.md`, `APPEND_SYSTEM.md`, skills, extensions or trust settings; `--no-session --no-approve --no-extensions --no-skills --no-prompt-templates --no-mcp --no-themes` |
| Role instructions | A role preamble in the prompt | `--append-system-prompt <role file>`; the worktree's `AGENTS.md` loads from the working directory |
| Tools | `-t file` (read, search, write, patch; no shell), writes limited by `HERMES_WRITE_SAFE_ROOT` to the run worktree | The factory `confine` extension, see [Execution and sandbox](#execution-and-sandbox) |
| Turn limit | Per role, counted by the run process | None in Pi: the run process counts `turn_start` events, sends SIGTERM at the limit and treats a stream without `agent_settled` as failed |
| Cost | `estimated_cost_usd` in the session store | `cost.total` in the JSON events |

- The run process kills any session that passes its wall-clock deadline. After a killed elephant turn, it runs `hermes sessions discard <session-id>` before resuming.

### Goldfish bench

The goldfish bench picks the model, effort and harness for implementers and, separately, for reviewers.

| | Implementers | Reviewers |
|---|---|---|
| Candidates | Haiku 5.5 at low, medium and high; Sonnet 5.5 low as reference; all on Pi | Same |
| Bench task set | About 20 fixture-repository tasks with hidden tests | About 15 task lists with seeded defects plus 5 clean ones; about 15 changes with seeded defects |
| Winner | Lowest cost per passed task within 10 points of the reference's pass rate | Plan review: cheapest catching at least 80% of seeded defects and flagging at most 1 in 5 clean task lists. Code review, scored as a trio: at most 5% of seeded defects missed, at most 15% of clean changes blocked; otherwise reviewers move up a model tier |

- A pilot runs first: 3 tasks, 1 repetition per configuration, each task run capped at $1. Its measured cost per task run sets the bench budget, which the operator approves.
- The full bench runs 3 repetitions per configuration, with the budget split evenly across configurations. A configuration that spends its share stops and is marked over budget.
- The elephant drafts the bench task set; the operator approves it once; it is frozen and versioned in the factory repository.
- The bench reruns whenever `models.yaml` or the Pi pin changes.

## Execution and sandbox

- Sessions run on the factory machine under the operator's account. Each starts from `env -i` with only `PATH`, `HOME`, the factory token, a fixed git identity, `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1`. The tracker key, the Jev key, the deploy key and the SSH agent socket are never passed.
- The run worktree is a standalone `git clone --no-hardlinks`, never a linked `git worktree`: a linked worktree lets a command move the target repository's refs. Its remote is read-only. The deploy key is loaded only by the run process and the daemon, when they push.
- Goldfish confinement is the factory's Pi extension `confine`, loaded with `-e`. It replaces the `bash` tool with one that runs each command in Anthropic's sandbox-runtime, pinned: writes only inside the run worktree, reads under `$HOME` and `/tmp` denied, no network, `.git/config` and `.git/hooks` read-only, other processes' information denied, the environment reduced to an allowlist. Its `tool_call` handler blocks file tools whose real path leaves the run worktree and denies every other tool.
- The elephant's Hermes process runs under `sandbox-exec` with the operator's home unreadable and other processes' information denied; Hermes confines writes but not reads.
- Without the process-information deny, a sandboxed command can read the token from other processes' environments; the factory refuses to start a session when the deny is missing.
- No session writes outside the run worktree: the run process writes the task list and the elephant memory files from the elephant's replies.
- Tests, lint and type-check run in a Docker container per run: all capabilities dropped, pids, CPU and memory caps, no network, the run worktree as the only mount.
- Dependencies install with the repository's `install_command` in a separate container step with open network access and the run worktree as the only mount, at run start and again when a file in `manifest_paths` changes. The run container never has network.
- The implementer has a `run_in_container` tool: it runs any command in the run container's image, under the same restrictions, so it can run the tests and read the installed dependencies. Reviewers do not have it.
- A file in `lockfile_paths` rewritten by that install is allowed when the task lists the manifest.
- Harness processes reach Anthropic directly; only the commands models run are cut off from the network.

## Decision points

Jev answers four closed questions.

| Decision point | Options | Input |
|---|---|---|
| Align go | proceed, give up with questions | Spec and assumption list |
| Plan finding | blocking, nit | One review finding and the task it names |
| Task failure | continue, re-plan, re-align | Failure output tail, task, ladder position |
| Non-merge route | give-up, re-align, re-plan, rework, in this order | Evaluate report |

- The run process builds each input state, at most 16k tokens, never the full diff.
- A spent cap removes its option. One option left is taken without asking Jev; none left means give-up.
- Task failure follows a fixed ladder: implementer, implementer, escalation, re-plan. Jev may only skip forward.
- Below a confidence of 0.7, or when Jev is unreachable, the elephant answers the same question with the same options. Both answers are recorded.
- Option descriptions must not contradict each other or the input; Jev is unreliable on contradictory criteria and can answer ambiguous states with high confidence.

## Evaluate and merge

Code decides merge. A merge needs every one of:

1. The full test suite green on the branch rebased onto the latest main.
2. Code checks green:
   - only files listed in the task list changed, plus the spec and any lockfile rewritten by the dependency install;
   - no protected path changed;
   - the diff under the repository's line cap (changed lines outside the spec and `test_globs`);
   - no file matching `test_globs` deleted and no line removed from an existing one, unless the task list names that file;
   - lint and type-check green when the repository declares them;
   - every acceptance check ID named by a new or changed test in `test_globs`.
3. Three code reviewers, each in fresh context, finding every acceptance check met, with file:line evidence. One reviewer marking a check unmet blocks.

A diff cap breach gives the run up, asking for the request to be split; it never reaches Jev. When the rebased suite is red, the run process first runs the baseline check on main: a red main pauses the repository and is not the run's failure. Any other blocked merge goes to Jev (see [Decision points](#decision-points)); the elephant turns findings into rework tasks.

The Evaluate report, posted on the issue, holds the code-check table, test log summary, diff stats, the three reviewers' findings, the verdict and, for a non-merge, Jev's confidence.

Merge mechanics:

- One squashed commit holding the spec and the code, fast-forward only, pushed with a factory git identity and a per-repository deploy key that only the run process and the daemon hold.
- If main moved since the rebase: rebase again, rerun the full suite and code checks, and rerun reviewers only when the rebase changed a file in the diff. At most 2 redos, then give-up.
- A rebase conflict becomes one implementer task limited to the conflicted files, with one attempt, then give-up.
- No test run after the merge and no automatic revert: main is the tree Evaluate tested. A red main is caught by the next baseline check.

## Intake, approval and the tracker

The factory is an external AI agent in the tracker with its own factory user.

| Action | Effect |
|---|---|
| Delegate an issue to the factory user (the tracker's delegate field) | Queues a run after the agent's delegation delay (120 seconds by default); the daemon claims it, and the run process keeps its 300-second lease alive with a heartbeat every 60 seconds |
| Cancel the agent run in the tracker | The next heartbeat reply ends the run; the issue stays where it is |
| Delegate back to the factory user with no new comment, from Spec review | Approves the spec |
| Delegate back with a comment, or after pushing a spec edit | Requests a revision |
| Move to Canceled from Spec review | Rejects the spec and ends the run; the issue stays Canceled |

- Waiting requests run oldest first; an approved parked run goes before new requests.
- A rerun of an issue starts a fresh branch from main; the earlier branch stays linked on the issue.
- Spec review allows 3 revision rounds, then give-up, with no time limit. Any later change to an approved spec returns to Spec review.
- A parked run ends its tracker agent run as success, awaiting review.
- Tracker project members are trusted to file requests.
- Assigning an issue queues no run; only delegation does.

What a run writes to the tracker:

| Post | Content |
|---|---|
| Agent run events | Run, message and tool-call events as the issue's transcript; result with input and output tokens (the tracker does not store cost) |
| Status comment, edited in place | Phase, task n of m, attempts, spend, branch |
| Spec | The spec, at Align |
| Evaluate report | See [Evaluate and merge](#evaluate-and-merge) |
| Merge or give-up post | Give-up: phase reached, trigger, questions, branch, spend, and the Evaluate report when one exists. Mentions the requester. |
| Pause post | The failing baseline output, on the issue of the run that found main red. Mentions the requester. |

Required tracker columns: Needs human; Spec review on repositories with the Align gate on.

## Caps, budgets and give-up

| Limit | Starting value |
|---|---|
| Implementer attempts per task | 2, then 1 escalation attempt |
| Rework rounds per run | 2 |
| Re-plans per run | 1 |
| Re-aligns per run | 1 |
| Spec review revision rounds | 3 |
| Plan review rounds | 2 |
| Main-moved redos at merge | 2 |
| Run wall-clock deadline | 2 hours, stopped while parked or paused |
| Run budget | $10, overridable per repository |
| Run budget reserve | 10%, for the elephant memory update and the give-up post |
| Diff cap | 400 changed code lines, overridable per repository |
| Jev confidence floor | 0.7 |
| Session turn and wall-clock limits, per role | Set from the bench pilot |

- Metering: the run budget is measured in the dollar cost each harness estimates at list price (Hermes's session store, Pi's `cost.total`) plus Jev's token counts priced from one table pinned in the factory repository. Neither harness enforces a budget, so the run process checks it after every goldfish turn and every elephant call and kills the session that crosses it.
- A usage-limit error from a session parks the run until the exhausted window's `resets_at`, read from `hermes usage --provider anthropic --json` (`used_percent`, `resets_at`); with no `resets_at` it parks for a fixed backoff. It is not a give-up and its clock is stopped. Reading a window never parks a run, because a window can read 100% while calls still succeed; the reading is only logged.
- Give-up triggers: a cap spent with no option left, a diff cap breach (in Plan, after a task or at Evaluate), the run budget spent, the deadline passed, two harness crashes in a row on the same step, an unresolved rebase conflict, an extension throwing, a failed config or image check.

## State, resume and retention

```text
$FACTORY_HOME/
  factory.sqlite
  runs/<run-id>/        task list, reports, worktree, hermes/ (the elephant's HERMES_HOME)
  repos/<repo>/         clone, lessons.md, codebase-map.md
  roles/<role>/         instructions per role
  pi-agent/             Pi agent directory for goldfish
```

- `factory.sqlite` (built-in `node:sqlite`) holds the queue, runs, steps, attempts, cap counters, session IDs and spend.
- One row per step: each session's role, model, effort, tokens, cost, duration and exit status; each Jev decision's options, probabilities, confidence and fallback; each `factory test` result. The run's history is rebuilt from these rows.
- State is written after each step. A dead run process or daemon resumes from the last completed step; the elephant continues with `hermes -z --resume <session-id>` after `hermes sessions discard` for a turn cut off by the kill; an interrupted session's uncommitted changes are discarded.
- Before a push, a merge or a tracker post, the run process checks whether it already happened.
- Each run row holds its run process ID. The daemon resumes a run only after checking that process is dead.
- Session directories and worktrees are deleted 7 days after the run ends; a parked run keeps its own. Database rows and tracker posts are kept.

## Elephant memory

| File | Holds | Cap |
|---|---|---|
| `repos/<repo>/lessons.md` | Decisions, conventions found, give-up lessons | 16k tokens |
| `repos/<repo>/codebase-map.md` | Layout and entry points of the target repository | 4k tokens |

The elephant reads both at Align and returns new versions when the run ends, compacted to fit; the run process writes them. The operator may edit either at any time; every change is diffed and recorded with the run.

## Extensions

An extension is a TypeScript module that fills one or more slots. The four phases are fixed.

| Slot | Kind | When two extensions fill it |
|---|---|---|
| Tool | List | All load: factory first, then target repository, each in name order |
| Phase hook (before or after a phase) | List | Same |
| Role prompt addition | List | Same |
| Role prompt replacement | Single | Target repository overrides the factory |
| Decision point options | Single | Same |
| Sandbox backend | Single | Same |
| Harness adapter | Single | Same |

- Sources: the factory repository's `extensions/` and each target repository's `.factory/extensions/`. Two extensions from the same source on one single slot fail the load.
- Hot reload: each run process imports the current extensions at its start. The daemon watches the extension directories and type-checks changes, rejecting one that fails. An in-flight run keeps the set it started with.
- No extension may replace or relax the merge gate, the caps, give-up triggers and failure ladder, run budget accounting, the protected-path check, or the tracker posts. Extensions may add checks.
- An extension that throws during a run gives the run up and is named in the give-up post. A check hook that throws counts as a failed check.

## Target repository config

The factory finds target repositories through `FACTORY_REPOS`, a list of repository URLs in its environment. Everything else lives in the target repository at `.factory/config.yaml`, a protected path.

```yaml
tracker_project: my-project       # required
test_command: npm test            # required
sandbox_image: node:26-bookworm   # required
test_globs: ["**/*.test.ts"]      # required
install_command: npm install      # optional
manifest_paths: [package.json]    # optional
lockfile_paths: [package-lock.json]  # optional
lint_command: npm run lint        # optional
typecheck_command: npm run check  # optional
align_gate: false
spec_dir: docs/specs
protected_paths: []               # .factory/ is always protected
diff_cap_lines: 400
run_budget_usd: 10
paused: false
```

| Field | Required | Default |
|---|---|---|
| `tracker_project` | Yes | |
| `test_command` | Yes | |
| `sandbox_image` | Yes | |
| `test_globs` | Yes | |
| `install_command`, `manifest_paths`, `lockfile_paths` | No | none: no install step |
| `lint_command`, `typecheck_command` | No | none |
| `align_gate` | No | `false` |
| `spec_dir` | No | `docs/specs` |
| `protected_paths` | No | `.factory/` only |
| `diff_cap_lines` | No | 400 |
| `run_budget_usd` | No | 10 |
| `paused` | No | `false` |

- Before each run the config must match the factory's published schema, the tracker project must have the required columns, the image must pull, and the baseline check must pass.
- When the baseline check finds main red, the daemon commits `paused: true`, posts on the issue of the run that found it and leaves waiting issues queued. The operator resumes by setting it back to `false`; the daemon rereads it every 60 seconds while a repository is paused.
- Runs can never change `.factory/`; the daemon can.

## Security model

| Exposure | Control | Accepted risk |
|---|---|---|
| Model-run commands on the factory machine | Goldfish bash in sandbox-runtime; elephant without a shell, under `sandbox-exec`; `env -i` session environment | The harness processes run under the operator's account; a harness bug outside the sandboxed commands reaches the operator's files |
| Push to main | Deploy key held by the run process and the daemon only; read-only worktree remote; `git push` blocked in sessions | A session that reads a key file on disk can still push |
| Dependency install | Separate step with only the worktree mounted; Evaluate's file check blocks changes outside the task list | An install script has open network access and can send the repository's source anywhere |
| Claude subscription token | Passed only to harness processes; sandboxed commands cannot read other processes' environments, the operator's home or the Keychain | Runs spend from the operator's own usage windows. The subscription is used through third-party harnesses, which Anthropic's terms may not allow |
| Target repository extensions | `.factory/` protected from runs; fixed core | An extension runs with factory privileges in every slot |
| Unreviewed merge | Fixed merge gate; fast-forward only; baseline check pauses a red repository | A defect the gate misses reaches main |
| Request text | Filed only by tracker project members | Request text reaches agents and elephant memory |

## Spikes

Each spike verifies a claim the design builds on before the slice that needs it.

| Claim | Needed by | Result |
|---|---|---|
| A tracker agent run triggered by delegation can be claimed, leased across the whole run, cancelled, and triggered again after a parked run ends | Intake, approval | Verified, except a lease held for 2 hours |
| A model command cannot read the factory token or the operator's credentials | Security model | Verified with the process-information deny and the read denies in place |
| `hermes -z --resume <session-id>` in a new process restores the elephant session, including after a kill | Resume, Spec review | Verified; a turn cut off by a killed gateway needs `hermes sessions discard` first |
| Role sessions ignore the operator's Hermes and Pi configuration and run side by side with their own instructions | Implement, Evaluate | Verified; Pi prompt templates and MCP isolation not exercised |
| The `confine` extension keeps a Pi session inside a standalone clone and blocks `git push` | Security model | Verified: 63 bash and 15 file-tool escapes blocked |
| Jev returns a choice with probabilities and a confidence for 2 to 4 options on a 16k-token input | Decision points | Verified on 69 calls; 39 of 42 clear cases right, the miss fell under the 0.7 floor |
| Haiku 5.5 passes the goldfish bench | Model pins | Open; fallback: the bench winner, Haiku at a higher effort or Sonnet 5.5 |
| Starting values (budgets, caps, diff cap, bench thresholds, Jev floor) fit real runs | Caps and budgets | Open; revised after the first 10 real runs |

## Build order

1. Spikes, as above.
2. Walking skeleton on the TypeScript fixture repository: one request, one task, one implementer on Pi under the `confine` extension in a standalone clone with a read-only remote, the full suite in the run container, a fast-forward merge. No Jev, no reviewers, no factory extensions.
3. Vertical slices, one per build issue:
   - plan review;
   - Evaluate code checks and code reviewers;
   - Jev decision points with elephant fallback;
   - caps, budgets and the failure ladder;
   - resume;
   - baseline check, pause and resume of a repository;
   - merge redo and rebase conflict;
   - Align gate and Spec review;
   - tracker agent run, status comment and posts;
   - extensions and hot reload;
   - elephant memory;
   - goldfish bench.

## Out of scope for v1

- Several runs at once.
- Several goldfish working at once.
- Requests with nothing to test, such as a documentation-only change.
- Changing the four phases through extensions.
