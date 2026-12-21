Phase: Bench draft, implementer tasks. Draft {{count}} tasks for the goldfish bench, which grades implementer models. Write no file.

The repository in your working directory is the fixture. Read `AGENTS.md`, `src/` and `test/` first. Each task runs alone on a fresh checkout of it: one implementer session gets the spec text and the task, then hidden tests you write grade the result.

Each task:

- Adds one small new behavior (one or two functions, 5 to 40 lines of code). Vary the difficulty: simple helpers, edge cases, a function that uses an existing one, a change to existing code.
- Is not a function the repository already has, and is unlike every task already drafted in this conversation.
- Has a `spec` in Markdown holding a numbered list of checks in the form `AC-1: <statement a test can check>`. The statement names the file, the exported function and its exact signature, so the hidden tests can import it.
- Lists in `files` every file the implementer may touch, including its own test files; in `tests` the test files it must add or change (also in `files`, matching `{{test_globs}}`).
- Has `acceptance`: every check ID of the spec.
- Has `hidden_tests`: complete test files under `{{hidden_dir}}` (`node:test`, `node:assert/strict`, `.ts` import extensions) that pass on a correct implementation and fail on a wrong or partial one, covering edge cases the spec states. They import only from paths the spec names.
- Has `expected_checks`: one line per behavior the hidden tests check.

Reply with one fenced `json` block and nothing after it:

```json
{
  "items": [
    {
      "title": "short imperative title",
      "spec": "# Title\n\n## Acceptance checks\n\n1. AC-1: ...",
      "files": ["src/example.ts", "test/example.test.ts"],
      "acceptance": ["AC-1"],
      "tests": ["test/example.test.ts"],
      "hidden_tests": [{ "path": "{{hidden_dir}}example.test.ts", "content": "..." }],
      "expected_checks": ["one behavior the hidden tests check"]
    }
  ]
}
```
