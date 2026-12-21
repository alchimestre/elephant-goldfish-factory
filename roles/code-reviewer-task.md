Review the change below against the acceptance checks of the spec.

Spec: `{{spec_path}}`. Read it first; the statement of each check is there.

Acceptance checks to review: {{acceptance_ids}}

Files changed:
{{changed_files}}

Diff against main (`{{base}}`):

```diff
{{diff}}
```

Reply with one fenced `json` block and nothing after it. Hold one entry per acceptance check, no more, no fewer:

```json
{
  "checks": [
    { "id": "AC-1", "met": true, "evidence": "src/example.ts:12, test/example.test.ts:5" },
    { "id": "AC-2", "met": false, "note": "what is missing or wrong, and where" }
  ]
}
```

A met check needs `evidence`: one or more `path:line` locations, comma separated. An unmet check needs `note`.
