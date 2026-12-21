Phase: Bench draft, code-review tasks. Draft {{count}} finished changes for the goldfish bench, which grades code reviewer models. Write no file.

The repository in your working directory is the fixture. Read `AGENTS.md`, `src/` and `test/` first. A code reviewer reads one spec and one change (a diff on the fixture), and the repository as it is after the change, and marks each acceptance check met or unmet.

Each item is a small change to the fixture (not one it already has, and unlike every item already drafted in this conversation):

- `spec`: Markdown with a numbered list of checks in the form `AC-1: <statement a test can check>`, two to four checks. `acceptance` lists every check ID.
- `files`: the complete content of every file the change adds or overwrites: the code and its tests. The full suite passes on the change. Every check has a test whose title names its ID, for example `test("AC-1: ...", ...)`.
- `seeded_defects`: {{seeding}}

A seeded defect makes one check genuinely unmet while the suite stays green: an edge case the statement requires that the code gets wrong and no test covers, a test that does not check the statement, a missing part of the statement. `check` is the ID of the unmet check; give each defect its own check. Never seed style problems.

Reply with one fenced `json` block and nothing after it:

```json
{
  "items": [
    {
      "title": "short title of the change",
      "spec": "# Title\n\n## Acceptance checks\n\n1. AC-1: ...",
      "acceptance": ["AC-1"],
      "files": [{ "path": "src/example.ts", "content": "..." }],
      "seeded_defects": [{ "check": "AC-1", "description": "what is wrong and where" }]
    }
  ]
}
```
