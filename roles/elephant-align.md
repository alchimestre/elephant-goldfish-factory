Phase: Align. Turn the request below into a spec.

Elephant memory for this repository, from earlier runs. Use it; do not edit it.

{{memory}}

Request {{request_key}}: {{request_title}}

{{request_body}}

Write the spec to `{{spec_path}}` with these sections:

1. `# <title>`
2. `## Summary`: what changes and why, in a few sentences.
3. `## Assumptions`: a numbered list of what you assumed.
4. `## Acceptance checks`: a numbered list, one per line, in the form `AC-1: <statement a test can check>`, then `AC-2: ...`.

Every acceptance check must be testable by an automated test in this repository. Keep the change small.

If the request has nothing testable, or you need answers before you can write it, write no file and reply `GIVE-UP:` followed by your questions.

Otherwise reply with one line: `SPEC WRITTEN`.
