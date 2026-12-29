# Discovery Taste Card (Rolling Rejection-Sampling Examples)

> Read by Discovery `worker` passes (except Zero-Prior blind runs) to calibrate high-leverage insight vs. low-value noise. Whenever the Owner gives explicit positive/negative feedback on Discovery outputs, `root` appends 1 concise real entry to workspace `examples.md` (seeding from the bundled copy on first edit) and prunes stale items (~8–12 rolling entries).

## Good Examples (High-Leverage Signals Wanted)
- **[Issue · User Lens] Parallel workspace mental-model gap**: Users save edits without committing and launch parallel tasks without knowing whether workers see committed `HEAD` or unsaved working-tree files. *Why it works*: Captures genuine user confusion in plain language without jargon or premature solutions.
- **[Issue · Domain Expert Lens] Preemption re-queueing causing O(N²) context blowup**: Live 48-hour trace inspection uncovered repeated message re-injection after `user_abort`, inflating context by 60k tokens in 4 minutes. *Why it works*: Firsthand telemetry pins down a high-leverage systemic bottleneck with clear verification criteria.
- **[Prompt · Domain Expert Lens] Systematic state-matrix & live context-waste audit**: Full end-to-end sweep of console interaction state transitions and live token waste. *Why it works*: One sharp exploration prompt surfaced 15 concrete state-machine bugs and 4 architectural cliffs in a single pass.
- **[Prompt · First-Principles / Physical-Limit Lens] Pushing latency, startup speed, and context density toward physical limits, testing cold-start onboarding on clean macOS/Windows machines, or questioning where multi-agent workflows create 10x user value**: Targets real blind spots and step-function opportunities.

## Bad Examples (Low-Value Noise to Reject)
- **[Anti-Pattern · Static Micro-Audit Padding] Batch file-permission and symlink micro-findings**: Scanning source files statically to file minor host-permission edge cases divorced from core user workflows. *Why it fails*: Easy to cite `file:line` numbers, near-zero product leverage.
- **[Anti-Pattern · Disguised Solution Pitch] "Mission Control Cockpit" / "Pocket Control Tower" UI pitches**: Wrapping internal backend concepts and legacy dashboard widgets into a feature proposal dressed up as a user pain point. *Why it fails*: Crosses into pitching `How` and adds cognitive clutter instead of reducing user effort.
- **[Anti-Pattern · Shallow SaaS Wrapper Ideas] Generic chargeback-packet builders or commodity Markdown editors**: Repackaging mature single-player SaaS workflows without deep domain context or multi-agent leverage. *Why it fails*: No durable context moat or 10x advantage over off-the-shelf tools.
