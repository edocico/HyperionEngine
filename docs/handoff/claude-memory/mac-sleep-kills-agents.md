---
name: mac-sleep-kills-agents
description: "On the Mac on battery the system sleeps after 1 minute idle (pmset sleep 1), which interrupts every in-flight agent request; start caffeinate before long workflows, with a Bash timeout at least as long"
metadata:
  node_type: memory
  type: feedback
  originSessionId: 51486f39-3f86-446c-b32f-c4ebc4596b11
  modified: 2026-10-05T00:16:31.151Z
---

On battery the MacBook's `pmset` has `sleep 1` (system sleep after 1 minute of idle) and `displaysleep 2`. Each sleep interrupts every in-flight API request of workflow agents ("[Request interrupted by user]" in their transcripts) and the runner restarts them FROM SCRATCH; one agent's request can also hang until a later wake. On 2026-09-30 this turned a ~25-minute workflow into ~2 hours (agents restarted up to 6 times; `pmset -g log` showed the sleeps matching the agents' 10-minute gaps exactly).

**Why:** the user works away from the keyboard while workflows run, so the machine goes idle; a lost workflow run costs tokens and hours.
2026-10-04/05 (step 6): two chained 2-hour background caffeinates expired at ~22:40 while a workflow ran; the expiry notification reached the session only at 00:27, and by then the Mac (AC unplugged around 00:44) was sleeping: one reviewer agent restarted 3 times. A DETACHED caffeinate outlives the Bash tool's 2-hour cap: `nohup caffeinate -i -t 28800 >/dev/null 2>&1 & disown` from a foreground Bash call, then `pgrep -fl caffeinate` to confirm. Use it for any multi-hour session; `-i` cannot stop lid-close sleep on battery. For GPU sessions use `-dimsu` (on AC): `-d` also prevents DISPLAY sleep (displaysleep is 10 min on AC), and a sleeping display can stop Chrome's requestAnimationFrame, so the engine and every probe stall (2026-10-06, step 6: started before the Task 10 GPU workflow; `pmset -g assertions` shows PreventUserIdleDisplaySleep).

**Automated since 2026-10-09 (master 4a09a9e, local until step 7's push):** the PreToolUse hook `.claude/hooks/keep-awake.sh` starts a detached `caffeinate -dimsu -w <Claude Code pid>` on every `Workflow` call (once per Claude Code process; it dies with the session, the display stays on until then), and `.claude/skills/gpu-check/scripts/gpu-infra.sh up` starts its own `caffeinate -dimsu -t 28800` for GPU sessions (`down` stops it). The manual recipe below is still the fallback for long jobs that are not Workflow calls (a background Agent, a long Bash job) or when the hook is not loaded. Open owner decision (asked 2026-10-09): keep `-w` only, or add a `-t` cap re-armed by later Workflow calls and/or drop `-d` for workflows.

**How to apply:** before a long workflow or a long background job on the Mac, check `pmset -g` (or `pmset -g ps` for AC/battery) and start `caffeinate -i -t <seconds>` with `run_in_background: true` AND a Bash `timeout` at least as long (the default background limit is 30 minutes, which silently killed the first caffeinate; max 7 200 000 ms). On AC power `sleep` may differ, check it. Diagnose stalls with `pmset -g log | grep -E "Entering Sleep|Wake from"`. Related: [[mac-m2-gpu-tests]].
