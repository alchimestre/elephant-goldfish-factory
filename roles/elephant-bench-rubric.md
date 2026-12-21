Phase: Bench draft, scoring rubric. The task set is drafted. Write the scoring rubric a reviewer of the set reads before approving it. Write no file.

The factory scores mechanically; describe what it does, in plain sentences, one short paragraph per task kind, and say what a passing and a failing run look like for the tasks you drafted:

- Implementer tasks: a run passes when the session ends cleanly, changes only the files the task lists, adds the tests it names, and the full suite plus your hidden tests are green in a container.
- Plan-review tasks: a seeded defect is caught when a finding names its task. A task list with no seeded defects is flagged when the reviewer reports any finding.
- Code-review tasks: three reviewers review each change. A seeded defect is caught when any reviewer marks its check unmet. A change with no seeded defects is blocked when any reviewer marks a check unmet or gives no usable verdict.

Add what you know that helps the reviewer judge the set: how you varied difficulty, which seeded defect kinds you used, what the hidden tests cover.

Reply with one fenced `json` block and nothing after it:

```json
{ "implementer": "...", "plan_review": "...", "code_review": "..." }
```
