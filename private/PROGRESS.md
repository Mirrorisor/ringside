# Private market: progress and how to resume

Branch `grok/private-market` (never merge to main from here; PR only after CI is green).
Working clone `/workspace/ringside-private`. Notes and logs outside git:
`/workspace/ringside-private-notes/` (soak/circuit logs, generator script `gen/`).
Keypairs (never in git): `~/.config/ringside-private/{program-keypair.json,payer.json}`;
copy the program keypair to `private/target/deploy/ringside_private_perps-keypair.json` before deploying.
Toolchain: `source /workspace/ringside-arcium/env.sh` (Arcium 0.16, Anchor 1.0.2, Solana 3.1.10 on PATH;
a copy is in `/workspace/ringside-private-tools`).

## Done
- [x] `private/math`: plaintext spec + fuzz/invariant suite (proptest; I1..I7, review regressions).
- [x] `private/encrypted-ixs`: 9 circuits mirroring the spec; differential tests vs the spec
      (found and fixed a negative-cap clamp bug in `settle_full`).
- [x] Review requirements folded in: crypto C-1/H-1/H-4/M-1/M-3/L-1/L-4, red-team RT-03/04/05/06, P-1/P-2/P-3,
      UI (a)-(f). See `docs/TRUST.md` §"Review items".
- [x] `INTERFACE.md` (program id, layouts, seeds, tags, instructions).
- [ ] `programs/ringside_private_perps`: written (generated boilerplate: `/workspace/ringside-private-notes/gen/gen_program.py`
      + `program_body.rs`, edit those then re-run the generator), **not yet compiled**.

## Next
1. `cd private && arcium build` (fix compile errors; commit IDL to `private/idl/`).
2. Arcium localnet (only when the spike's localnet is down: `docker ps`), `scripts/e2e.ts`: open account → open → mark move → liquidate (partial/full) → close → withdraw → stall/cancel → escape. Record latency/cost in `docs/RESULTS.md`.
3. CI job `private-math` (cargo test in `private/math`) — must stay green with client/e2e/programs.
4. Docs: ARCHITECTURE.md, TRUST.md (trust model, leaks, PQ status).
5. Devnet under the new program ID only if SOL is available.
