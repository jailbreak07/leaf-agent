# leaf-vnext Repo Rules
- Tests: run `node scripts/run-tests.mjs <file>` (or `env -i` isolated `/tmp` dirs); never touch live Leaf data directories or system runtime sockets. Run `npm run check:arch` after cross-package or contract edits.
- Public hygiene: zero hostnames, private paths, or internal `Ixxxx` IDs in code/tests/docs/commits. Construct secret-scanner test prefixes (Stripe/GitHub/AWS/etc. key prefixes) via runtime string concatenation so no contiguous prefix literal appears in source.
- Boundaries: keep `skills/skill-creator/` untouched; keep `context_embeddings` dormant; delete confirmed dead code/shims/orphan tests cleanly. Never write `./deliverables/` or hidden worktrees in repo.
- Progressive docs: skip docs for single-file fixes. When touching UX, cross-package contracts, context assembly, or harnesses, read `PROJECT.md` and jump to the matching `docs/PROJECT-*.md` section.
