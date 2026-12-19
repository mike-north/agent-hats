---
name: launch-blind-subject
description: Start a blind test subject for a DX study, so it sees only the study workspace and the user-facing docs, then collect its transcript. Use when a study calls for a fresh subject session.
---

# Launch a blind subject

A blind subject is its own top-level session, never a subagent: subagents inherit your folder,
permissions, MCP servers and instructions. Start each subject with the blind-subject recipe:

```
hats blind <subject-profile> --host claude|codex --cwd <study workspace> -- <host args>
```

- `<subject-profile>`: the profile built for subjects (for example one wearing the
  think-aloud-reporter hat). Not your own profile.
- `--cwd`: the study workspace you prepared: the software, the docs bundle, the task. Nothing else
  of the product's source should be in it.
- Host args: the task prompt, for example `-- -p "$(cat task.md)"` for Claude or
  `-- exec "$(cat task.md)"` for Codex.
- `--pass-env ANTHROPIC_API_KEY` (or `OPENAI_API_KEY`) only when the seat signs in with a key.
  No other variable from your shell reaches the subject.
- `--host codex` for some subjects gives the study a second population that doesn't share the
  coder's model.

What the recipe gives each subject: a fresh config root, an empty HOME, memory off on both hosts,
no transcripts or trust from earlier sessions or from your own setup. Several subjects can run at
once; each takes the next free seat, and each seat signs in once.

When the session ends, the recipe prints where the run went:
`$XDG_STATE_HOME/agent-hats/blind/<profile>/runs/<session>/`, with `root/` (the subject's
transcripts) and `home/` (anything it wrote to HOME). Read the feedback from there. Don't edit
raw results; write findings in your own files.

What it can't do: stop a subject with a shell from reading absolute paths elsewhere on the
machine. When a study needs that to hold, the seat has to run as its own OS user, container or VM.
Record which one the study used next to its results.

Don't coach the subject, and don't change the task, the docs bundle or the questionnaire in the
middle of a study series. A protocol change is its own proposal.
