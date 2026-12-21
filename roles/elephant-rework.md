Phase: Rework. Evaluate refused the merge. The work already done is committed on the run branch; the task list you wrote stays as it is. Do not write any file.

The Evaluate report:

{{findings}}

Reply with extra tasks that fix exactly the defects the report names, in one fenced `json` block and nothing after it, in the same format and under the same rules as the task list:

```json
{
  "diff_estimate_lines": 10,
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

- `diff_estimate_lines` estimates only the changed code lines of the new tasks.
- `files` lists every file the task may touch, including its test files; `tests` lists the test files it adds or changes, each in `files` and matching `{{test_globs}}`.
- `acceptance` lists the acceptance check IDs the task covers.
- The new tasks are implemented after the existing ones, in your order.
