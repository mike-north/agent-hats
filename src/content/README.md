# src/content/

Puts a hat's own skills, subagents, commands, hooks and MCP servers in the compiled root where a
person's own would be. `contributor.ts` has the table of places and the clash rule, `items.ts` reads a
layer folder, `codex.ts` translates to Codex's forms.

## Checked by running the hosts (Dec 31, sandbox)

Claude Code 2.1.358 and Codex 0.180.0 against the scripted model server. The parts marked (e2e) are
repeated by `test/e2e/hat-content.e2e.test.ts`.

- Claude Code calls a user skill by its frontmatter name, else its folder, and runs it over a project
  skill of the same name (e2e). A project's subagent and MCP server win over the user's (e2e).
- User MCP servers live in `.claude.json`; `${CLAUDE_CONFIG_DIR}` expands there. A server passed with
  `--mcp-config` beats the project's, which a user's own doesn't, so we don't use it.
- Codex loads `skills/<name>/` and `agents/<name>.toml` (`name`, `description`,
  `developer_instructions`) from `CODEX_HOME` (e2e). It has no custom commands: `prompts/*.md` isn't read.
- Codex refuses the whole `config.toml` over one hook handler type it doesn't know, such as `http`.
  An event it doesn't know is fine.
- Codex also lists skills from `~/.agents/skills` in every root, so yours show up in every hat there.
