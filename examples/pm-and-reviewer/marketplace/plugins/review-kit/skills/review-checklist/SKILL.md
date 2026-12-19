---
name: review-checklist
description: The order to review a pull request in - correctness, security, API shape, then style.
---

# Review checklist

1. Correctness: does the change do what the PR says, on every path it touches?
2. Security: input handling, secrets, permissions.
3. API shape: names, defaults, what a caller has to know.
4. Style last, and only where it hides a bug.

Label every finding: fixed-in-PR, filed-for-PM, or nit.
