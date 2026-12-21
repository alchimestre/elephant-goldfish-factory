Review the task list below against the spec.

Spec: `{{spec_path}}`. Read it first. It defines these acceptance checks: {{acceptance_ids}}

Task list (tasks are numbered from 1, in this order):

```json
{{task_list}}
```

Reply with one fenced `json` block and nothing after it. `task` is the number of the task the finding is about. Use an empty list when you have no findings:

```json
{
  "findings": [
    { "task": 2, "finding": "what is wrong, and what would go wrong if the task is followed as written" }
  ]
}
```
