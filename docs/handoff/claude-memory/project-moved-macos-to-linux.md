---
name: project-moved-macos-to-linux
description: "HyperionEngine machine history — Mac Desktop clone until 2026-08-04, Fedora 2026-09-23..09-29, Mac fresh clone ~/Code/HyperionEngine 2026-09-29..11-03, moved to ~/Desktop/Code/HyperionEngine by 2026-11-18 — and where each copy of the Claude memory lives"
metadata:
  node_type: memory
  type: project
  originSessionId: 313ad3ec-7cae-433f-b2d5-90ac7dd0565f
  modified: 2026-11-18T06:19:04.194Z
---

Machine history of the clone:
- macOS, `~/Desktop/Code/HyperionEngine`, until 2026-08-04 (last Mac commit `04b973b`).
- Fedora Linux, `/home/edoardocicognani/Code/HyperionEngine`, from 2026-09-23 to 2026-09-29 (RTX 4060 + AMD iGPU, see [[linux-webgpu-chrome-flags]]).
- macOS again from 2026-09-29: a fresh clone at `~/Code/HyperionEngine` on an Apple M2 Pro, the canonical machine ([[mac-m2-gpu-tests]]).
- **Moved by the owner to `~/Desktop/Code/HyperionEngine`** between 2026-11-06 and 2026-11-18 (the old August Desktop clone is gone; `~/Code` no longer exists). iCloud Drive was off on 2026-11-18 (no `~/Library/Mobile Documents/com~apple~CloudDocs`), so the old "Desktop is iCloud-synced" worry does not hold now.

What a path move breaks (found 2026-11-18, all keyed by the absolute path):
- The project memory slug: Claude Code loads `~/.claude/projects/-Users-edoardocicognani-Desktop-Code-HyperionEngine/memory/`. The old slug `-Users-edoardocicognani-Code-HyperionEngine` still holds the copy this one was made from (2026-11-18), plus every old session transcript and workflow journal (paths cited in the ledgers and in this memory point there).
- Local-scope MCP servers in `~/.claude.json` (`projects[<path>].mcpServers`): `chrome-devtools-gpu` (npx chrome-devtools-mcp@latest, `--userDataDir=~/.cache/chrome-devtools-mcp/chrome-profile-webgpu`, `--chromeArg=--enable-webgpu-developer-features`) had to be re-added with `claude mcp add --scope local` and connects only in a NEW session.
- Absolute paths written in gitignored SDD workspaces (`.superpowers/sdd/*/task-*-steps.md`) and in old committed plans (history; leave those).

Memory copies: the August Mac memory (6 files) was moved to `~/.Trash/claude-projects-Desktop-slug-2026-08` on 2026-09-30 (nothing unique left). On 2026-09-29 user-preferences and verify-before-asserting were carried into this set. `.claude/skills/close-phase/SKILL.md` computes the slug from the clone since 2026-09-30 (commit 41e277c).

**Why:** found in the 2026-09-23 Linux resume audit, in the 2026-09-29 Mac setup audit, and on 2026-11-18 when the session started with an empty memory and no `chrome-devtools-gpu` after the move.
**How to apply:** memory travels between machines only through `docs/handoff/claude-memory/` in git. After a path move, copy the old slug's memory, re-add local MCP servers, and fix workspace paths before any GPU leg. On the Mac the macOS gotchas in CLAUDE.md (BSD grep, Metal) are the local reality; the Linux ones (Vulkan flags, initScript, NVIDIA) are not.
