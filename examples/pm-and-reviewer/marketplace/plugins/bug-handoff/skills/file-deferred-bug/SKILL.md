---
name: file-deferred-bug
description: File a deferred-bug record when you find a bug you won't fix now, or read the records waiting for triage.
---

# File a deferred bug

Write one Markdown file per bug under `bugs/deferred/`, named `<yyyy-mm-dd>-<short-slug>.md`, with
these fields and nothing else:

- **Evidence**: a repro, a failing input, or the log lines that show it.
- **Observed impact**: what goes wrong for whom.
- **Suspected area**: a repo-map area (runtime-source, tests, docs, specs), not a guess at the fix.
- **Estimated size**: trivial, small, or large.
- **Blocks this PR**: yes or no, and why.
- **Found by**: the profile that filed it.

There is no priority field. Priority is the product manager's call.
