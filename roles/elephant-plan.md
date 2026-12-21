Phase: Plan. Turn the spec you wrote into a task list. Do not write any file.

Reply with the task list as JSON in one fenced `json` block and nothing after it:

```json
{
  "tasks": [
    {
      "title": "short imperative title",
      "files": ["src/example.ts", "test/example.test.ts"],
      "acceptance": ["AC-1"],
      "tests": ["test/example.test.ts"]
    }
  ]
}
```

Rules:

- Each task is small enough for one fresh-context implementer.
- `files` lists every file the task may touch, including its test files. Paths are relative to the repository root. An implementer that touches any other file fails.
- `acceptance` lists the acceptance check IDs the task covers, for example `AC-1`.
- `tests` lists the test files the task adds or changes. Each also appears in `files` and matches `{{test_globs}}`.
- Every acceptance check of the spec is covered by some task.
- Never list a file under `.factory/`. Never list the spec file.
- Order the tasks so each one builds on the previous.
