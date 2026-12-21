Phase: Memory. The run has ended: {{outcome}}.

Return new versions of the two memory files for this repository. Do not write any file; the run process stores your reply.

- `lessons.md`: decisions taken, conventions you found in the repository, and what to do differently next time (give-up reasons and what would have avoided them). Keep earlier lessons that still hold; drop stale ones; merge duplicates. At most {{lessons_cap_tokens}} tokens.
- `codebase-map.md`: layout and entry points of the repository: the directories, the main modules, the test and build commands. At most {{map_cap_tokens}} tokens.

Compact each file to fit its cap. Reply with exactly these two blocks and nothing else:

<lessons.md>
...the whole new file...
</lessons.md>

<codebase-map.md>
...the whole new file...
</codebase-map.md>
