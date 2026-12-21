Phase: Bench draft, plan-review tasks. Draft {{count}} task lists for the goldfish bench, which grades plan reviewer models. Write no file.

The repository in your working directory is the fixture. Read `AGENTS.md`, `src/` and `test/` first. A plan reviewer reads one spec and one task list, and the repository, and reports findings against tasks.

Each item is a small change to the fixture (not one it already has, and unlike every item already drafted in this conversation):

- `spec`: Markdown with a numbered list of checks in the form `AC-1: <statement a test can check>`, three to five checks.
- `task_list`: two to five tasks, in order. A task has `title`, `files` (every file it may touch, including its tests), `acceptance` (check IDs it covers) and `tests` (test files it adds or changes, also in `files`, matching `{{test_globs}}`). The list must look plausible at a glance.
- `seeded_defects`: {{seeding}}

A seeded defect is one a reviewer can find by reading the spec, the list and the repository: an acceptance check no task covers, a task that needs a file its `files` do not allow, two tasks that change the same code conflictingly, tasks in the wrong order, a task that contradicts the spec. Put each defect on its own task; `task` is that task's number, counted from 1. Never seed wording, naming or style problems.

Reply with one fenced `json` block and nothing after it:

```json
{
  "items": [
    {
      "title": "short title of the change",
      "spec": "# Title\n\n## Acceptance checks\n\n1. AC-1: ...",
      "task_list": [
        { "title": "short imperative title", "files": ["src/example.ts", "test/example.test.ts"], "acceptance": ["AC-1"], "tests": ["test/example.test.ts"] }
      ],
      "seeded_defects": [{ "task": 1, "description": "what is wrong and why following the list as written fails" }]
    }
  ]
}
```
