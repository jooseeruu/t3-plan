---
description: Enter or manage Claude's native Plan mode ([task] | off [instructions] | status)
argument-hint: "[task | off [instructions] | status]"
---

Handle this `/plan` command according to the user arguments below while respecting the hook status context provided for this session:

- **`status`** (case-insensitive, exact word):
  Report the current Plan mode status shown in the hook context (active/inactive and native plan directory `~/.claude/plans`) concisely to the user. Do not modify any files or enter/exit Plan mode.

- **`off` or `exit`** (case-insensitive first word, optionally followed by instructions):
  Plan mode is now OFF for this session.
  - If instructions follow `off` or `exit`, carry out those instructions now.
  - Otherwise, briefly confirm that Plan mode is OFF and wait for the user's next instruction without making any file changes.

- **Any task description or empty arguments**:
  1. Call `EnterPlanMode` immediately if you are not already in Plan mode.
  2. Follow Claude Code's native Plan mode workflow: explore the codebase read-only, clarify ambiguities with `AskUserQuestion` if needed, write or refine your implementation plan inside `~/.claude/plans/`, and finish by calling `ExitPlanMode` so T3 Code renders the native proposed-plan card.
  3. If arguments are empty, inspect the current conversation context and either begin planning or ask what the user wants to plan.
  4. Do not modify repository files until the user explicitly exits Plan mode (`/plan off` or T3 Code's **Implement Plan** button).

User arguments: $ARGUMENTS
