# Elephant-Goldfish Factory

An autonomous code factory: it takes a plain-language request and delivers a commit merged to a target repository's main branch.

## Language

**Run**:
One pass of the factory over one request, from Align to a merge or a give-up.
_Avoid_: Job, task, session

**Request**:
The plain-language issue that starts a run.
_Avoid_: Ticket, prompt, input

**Target repository**:
A repository the factory changes, declaring one test command and one sandbox image.
_Avoid_: Project, codebase

**Elephant**:
The long-context role that holds the design and makes the run's judgement calls.
_Avoid_: Planner, orchestrator

**Goldfish**:
A fresh-context role given one small, self-contained job.
_Avoid_: Worker, subagent, coder

**Implementer**:
A goldfish that writes the code for one task.
_Avoid_: Coder, worker

**Reviewer**:
A goldfish that reviews a task list (plan reviewer) or a finished change (code reviewer).
_Avoid_: Judge, critic

**Tracker**:
The issue tracker that holds requests, specs, reports and runs.
_Avoid_: Plan (that is a phase), board

**Daemon**:
The factory's long-lived process: it takes requests, starts run processes and checks extensions.
_Avoid_: Host, server, orchestrator

**Run process**:
The child process that executes one run with the extensions loaded at its start.
_Avoid_: Worker, job

**Factory machine**:
The computer the daemon, run processes and harness sessions run on.
_Avoid_: Host, server

**Operator**:
The person who runs the factory machine, resumes paused repositories and approves the bench task set.
_Avoid_: User, admin, owner

**Requester**:
The tracker project member who created a request's issue; approves its spec and receives the run's mentions.
_Avoid_: Reporter, author, user

**Run container**:
The Docker container, one per run, where tests, lint and type-check run with no network.
_Avoid_: Sandbox (that is the isolation, not the instance), box

**Align gate**:
A human approval of the spec before Plan starts, switched on per target repository.
_Avoid_: Spec review, sign-off

**Give-up**:
The end of a run that merges nothing and hands the request back to a human.
_Avoid_: Failure, abort

**Harness**:
The agent program that runs one model session for a role, driven by the factory through one interface.
_Avoid_: Runtime, agent, CLI

**Goldfish bench**:
The measured comparison that picks the model, thinking level and harness for implementer and reviewer goldfish.
_Avoid_: Eval, benchmark suite

**Bench task set**:
The frozen, versioned tasks and seeded plans the goldfish bench grades against.
_Avoid_: Fixtures, test cases

**Decision point**:
A closed-choice branch in a run that Jev decides, with a fixed option list and an elephant fallback.
_Avoid_: Gate, router, classifier

**Extension**:
A TypeScript module that fills one or more slots, loaded fresh at the start of each run.
_Avoid_: Plugin, add-on

**Slot**:
A named place an extension may fill: role prompt, tool, decision point, phase hook, sandbox backend or harness adapter.
_Avoid_: Hook point, extension point

**Protected path**:
A path in a target repository no run may change; Evaluate blocks a merge that touches one.
_Avoid_: Forbidden path, locked file

**Elephant memory**:
The per-repository lessons file and codebase map the elephant reads at Align and rewrites after each run.
_Avoid_: Context, knowledge base

**Factory config**:
The `.factory/config.yaml` file in a target repository that holds every setting the factory uses for it.
_Avoid_: Repo settings, manifest

**Paused**:
The state of a target repository the factory starts no run on, set when the baseline check finds main red.
_Avoid_: Disabled, frozen

**Factory user**:
The factory's tracker agent user; delegating a request to it starts a run, and each run shows on the issue as an agent run.
_Avoid_: Bot

**Baseline check**:
The test run on a target repository's latest main before a run starts.
_Avoid_: Pre-flight, smoke test

**Spec review**:
The tracker column where a parked run's spec waits for human approval when the Align gate is on; delegating it back to the factory user approves it.
_Avoid_: Approval queue, pending

**Parked**:
The state of a run waiting on Spec review (`spec_review`), on an exhausted Anthropic usage window (`usage_window`) or on a Paused repository (`repository_paused`): it holds no run slot, its clock is stopped and its elephant session is closed. A usage-window run resumes by itself after the reset; a run parked for a Paused repository resumes once the repository is resumed.
_Avoid_: Paused (that is a repository state), suspended

**Run budget**:
The most a run may spend across all its sessions and Jev calls, with 10% reserved to close the run.
_Avoid_: Cost cap, quota

## Phases

**Align**:
The phase that turns a request into a spec.
_Avoid_: Discovery, refinement

**Plan**:
The phase that turns a spec into a task list.
_Avoid_: Breakdown, decomposition

**Implement**:
The phase in which goldfish complete tasks one at a time.
_Avoid_: Build, code phase

**Evaluate**:
The phase that judges the finished change and gives the run's verdict.
_Avoid_: Review, judge, QA

## Artifacts

**Spec**:
The description of what a run will change and why, with its assumptions, kept in the target repository.
_Avoid_: Design doc, requirements

**Acceptance check**:
A numbered, checkable statement in the spec that tasks list and test names carry.
_Avoid_: Acceptance criterion, requirement

**Task list**:
The ordered tasks for one run, kept with the run and never committed.
_Avoid_: Plan (that is the phase), breakdown

**Task**:
One goldfish-sized unit of work: the files it may touch, its acceptance checks and the tests that must pass.
_Avoid_: Step, subtask, ticket

**Evaluate report**:
Evaluate's findings and its single verdict: merge, rework, re-plan, re-align or give-up.
_Avoid_: Review, judgement

**Rework**:
Tasks the elephant writes from Evaluate's findings, sent back to Implement.
_Avoid_: Fix-up, retry
