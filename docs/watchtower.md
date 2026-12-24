# Watchtower spec (W PR0)

Status: draft, for review. Phase 1 (devnet, no program change). Written 13 Dec 2026 against main `dad2834`; updated 22 Dec 2026 for main `09fb431` (BLS12-381 proofs, proof versions, openings bound to the memo).

The watchtower keeps an away trader's private position fresh so it is not forfeited. It never sees the position. The trader's device
proves a **ladder** of future refreshes ahead of time and hands over the proofs only; the watchtower picks the proof that fits the mark
and sends it with `refresh_delegated`. It can never close, settle, withdraw or move funds.

This document fixes the formats so the builder (W PR1), the planner (W PR2) and the store and upload API (W PR3) can be written side by
side. The ladder format, the grid and the signed messages are code already: `client/src/zk/ladder.ts`, tested in
`client/test/zk-ladder.test.mjs`. Everything else here is the contract those PRs implement. The runbook part is filled in by W PR4.

Sources: the watchtower build plan and the roadmap (Claude Docs, 12 Dec 2026), and the code at main. Where this spec differs from the
plan, the difference is called out under "Corrections to the plan".

## 1. What it protects against

A private position stays alive only while someone proves it healthy. Its public range `[lo, hi]` expires after `range_lifetime_secs`
(24 h in the pilot), and anyone may call `mark_out_of_range` when the mark leaves the range or the range has expired. After
`grace_slots` of continuous observation (300 slots, about 2 minutes, on majors; 150 on memecoin markets) anyone may `forfeit`: a forced
close with a 10% penalty. A trader who closes the laptop for a day loses the position.

`refresh` and `refresh_delegated` reset both: a new range around the current mark and a new 24 h expiry. Since PR #24 an owner can name
one refresher per position (`set_refresher`), and that key may call `refresh_delegated`, which runs exactly `do_refresh` and has no
token account in its account list.

## 2. Code facts the design rests on

All checked in `programs/ringside_zk_perps/src/lib.rs` and `state.rs` at `09fb431`.

- Proofs are Groth16 over BLS12-381, 192 bytes compressed (`-A` 48, `B` 96, `C` 48). The commitment is Poseidon in its own tagged domain,
  and its salt is derived from the memo key, the account and the memo's nonce (`client/src/zk/opening.ts`).
- Every position stores the proof version and key fingerprint it was opened under. `do_refresh` first requires both to be the program's
  (`require_current_proof`); a position opened under others can only be refunded (`refund_outdated`). Every `ZkAccount` is 563 bytes, whoever opened it.
- `refresh_delegated` takes the refresher, the market, the position and the `ZkRefresher` entry, plus the price account. It takes no
  `ZkMarketExt`. It costs about 164,000 compute units (`docs/zk-bls12381.md`); the client asks for 400,000.

- `do_refresh` requires `status == Open`. A position with a pending close cannot be refreshed but can still be forfeited.
- The new range must pass `range_on_grid(a.range_widths_bps, lo, hi, mark)` with the market's **current** mark, for any of the
  position's three snapshotted widths. The width ratio `hi / lo` must match `(1 + w) / (1 - w)` to within one part in 10^4, and the
  centre must be within `(hi - lo) / 40` of the mark: about `w / 20` of the price, where `w` is the half-width in bps (pilot widths
  1500, 2500 and 4000).
- The proof's funding index must satisfy `i_proof <= index` and `index - i_proof <= slack`, where
  `slack = max_rate_per_hour * refresh_slack_secs / 3600`.
- `Fmax = fmax_for(market.max_rate_per_hour, a.range_lifetime_secs) + slack`, using the market's **current** max rate, not a value
  stored with the position.
- The proof's public inputs are `commitment, C, E, Isnap, Inow, Fmax, lo, hi, maint_bps, account, owner, seq, params_version`. Every one
  except `lo, hi, Inow` is read from chain, and `seq` is incremented after each refresh. Nothing binds the time or the mark, so a proof
  made today lands next week if its range fits the mark then.
- `refresh_delegated` requires `has_one = refresher` and `entry.commitment == account.commitment` and
  `entry.account_created_slot == account.created_slot`. `clear_refresher` closes the entry and
  returns the rent.
- `set_params` cannot raise `max_rate_per_hour` while positions are open, but it can lower it. Lowering it changes `Fmax`, so every
  ladder proof stops verifying.
- Pyth-priced markets read the mark from a feed account, so a refresh on such a market passes the feed in the remaining accounts
  (`priceAccounts(market)` in the keeper; `refreshDelegatedIx` takes `remaining`).
- Pilot funding is off (`ratePerHour 0`), so the funding index never moves and ladders last until their seqs are used.

## 3. Trust

| Action | Ringside watchtower (ladder) | Why |
| --- | --- | --- |
| Move a range to a fresh one around the mark | Yes, within the band and the ladder's depth | `refresh_delegated` |
| Withdraw, settle, claim or move USDC | No | no token account in `RefreshDelegated` |
| Request a close or forfeit | No | owner-only or keeper paths; the watchtower never calls `forfeit` or `mark_out_of_range` |
| Refresh a position it was not named for | No | `has_one = refresher`, entry pinned to the commitment |
| Keep acting after the trader revokes | No | `clear_refresher` closes the entry |
| See the side, size or secret | Not in the ladder, which holds proofs and public values; the band bucket can narrow side and size | section 5 |
| Learn roughly how far liquidation is | Yes, to the band bucket (±10, 20 or 30%) | symmetric band rule, section 5 |
| Choose when to refresh and which fitting range | Yes | it can refresh early and use the ladder up faster |
| Make a forfeit happen | Only by not acting | liveness, not theft |
| Link a wallet to the watchtower in public | Yes | `ZkRefresher` is a public account naming its key |

Decisions of 12 Dec 2026 that this spec builds in: the Ringside watchtower holds proofs only (1); bands are fixed buckets of ±10, 20 and
30% (2); ladder depth 10 (3); `refresh_ladder` is built before funding or mainnet (4); one shared signing key (5); free on devnet (6);
one machine, with a standby before mainnet (7). It runs on its own machine, apart from the app servers and the indexer. It never calls
`forfeit` or `mark_out_of_range`, so it never profits from a missed refresh. For vaults it holds proofs only and the manager settles.

## 4. The grid

A ladder covers every range a position might need inside a band around an **anchor** mark (the mark when the ladder was built). The
ranges are a fixed public function of four numbers, so the ladder carries no list of ranges and the watchtower cannot be handed a set
that leaks the side (section 5).

`ladderCentres(anchor, widthBps, stepBps, bandBps)`:

1. Start at `anchor`.
2. Step up: `c = floor(c * (10^4 + step) / 10^4)`, until a centre is at or beyond `floor(anchor * (10^4 + band) / 10^4)`. That last centre
   is included, so the band edge is covered.
3. Step down: `c = floor(c * 10^4 / (10^4 + step))`, until a centre is at or below `floor(anchor * (10^4 - band) / 10^4)`, also included.
4. Centres are listed lowest first. Range `i` is `rangeAround(centre_i, widthBps)`, the same shape the page and the program use.

The grid is refused (empty) when the anchor is 0 or at least 2^96, the width is under 12 bps, the step is 0 or over `maxStepBps`, the
band is not a bucket, any step fails to move the centre, the grid has more than 48 centres, or any range fails `rangeOnGrid` with the mark
at its own centre (this catches prices too small to step finely).

**Step.** The program accepts a centre within about `w / 20` of the mark, so centres `w / 10` apart would cover every mark exactly, with
no room for rounding or for the mark moving between the pick and the landing. The default step is `maxStepBps(w) = floor(9w / 100)`:
135, 225 and 360 bps for the pilot widths. That leaves each mark at least `w / 200` inside the tolerance of its nearest centre. A builder
may choose a smaller step for more room; a larger one is refused.

**Coverage.** For every mark in `[bottom edge, top edge]` the nearest centre's range passes `rangeOnGrid` (tested at 4,001 sampled marks
for each width and band at several price scales, from 2×10^-5 USD to 97,000 USD).

**Size.** Ranges per seq, and the size of a depth-10 ladder:

| Half-width | ±10% | ±20% | ±30% |
| --- | --- | --- | --- |
| 15% (step 1.35%) | 17 ranges, 32.9 KB | 32 ranges, 61.7 KB | 48 ranges, 92.4 KB |
| 25% (step 2.25%) | 11 ranges, 21.4 KB | 21 ranges, 40.6 KB | 30 ranges, 57.9 KB |
| 40% (step 3.6%) | 7 ranges, 13.7 KB | 14 ranges, 27.2 KB | 20 ranges, 38.7 KB |

A depth-10 ladder is 70 to 480 proofs. The largest is under 93 KB, which the upload API accepts in one request.

## 5. The band rule

The builder (W PR1) picks the **widest bucket in which every range of the grid, up and down, is provable** for the position, at every
seq of the ladder, and proves all of them. If no bucket is fully provable it builds no ladder and the page says the position is too
close to liquidation to cover.

A ladder that held only the healthy ranges would show where they stop, which is the liquidation price, and from which side, which is the
side. A symmetric bucket shows less, but it does show something, and the trader should be told what.

**What one ladder can reveal.** The watchtower knows the anchor, and reads the position's collateral and entry price from the chain. It
does not know side or size. A ±30% ladder says that liquidation is at least that far from the anchor in the position's direction. A
narrower one says more, because the builder picks the widest bucket that works: the position is provable at this bucket and not at the
next, so for each side the leverage lies in a range. A short loses health faster on a rise than a long does on the same fall, so at equal
leverage a short gets a narrower bucket (on a 25% width at 10% maintenance, 1.5x long gets ±30% and 1.5x short ±10%). Usually that means
"this side and leverage, or the other side at a lower leverage". When the anchor is far from the entry price, one of the two may be
impossible, and then one ladder pins the side and roughly the leverage.

**What repeated ladders would reveal.** Each ladder built at a new anchor is another measurement. If its bucket could differ from the
first one's, a few rebuilds would be enough to settle the side and narrow the size closely. So **a position's bucket is fixed at its
first ladder**: a rebuild uses that bucket or builds nothing, never a wider or a narrower one. This limits what rebuilds add, but not to
nothing: each rebuild still says the position is provable at that bucket around the new anchor, and a rebuild that never arrives can say
that it no longer is.

**How the builder knows the first bucket.** It never takes it from the watchtower. `buildLadder` keeps it on the device (`buckets`, for
example `storedBuckets(localStorage)`), keyed by position and commitment, or reads it from the owner's own earlier ladder (`previous`).
When neither knows it, the builder asks before proving anything (`confirmUnknownBucket`) and without a yes builds nothing: a new device
or cleared storage cannot tell a first ladder from a rebuild. A rebuild that cannot reach the first bucket fails with `bucket`, an
unanswered question with `bucket-unknown`.

The builder (`client/src/zk/ladder-builder.ts`) checks provability with the circuit's own inequality (`refresh.circom` `HealthAt`, both
range ends, the circuit's bit limits) before proving anything, so a refused build costs no proving time.

**How much it covers on the pilot parameters** (25% width, 10% maintenance, the pilot's 24 h Fmax, no funding accrued; leverages
checked: 1, 1.5, 1.8, 2, 2.2, 2.5, 2.8 and 3x): long up to 1.8x gets ±30%, 2x gets ±20%, 2.2x to 2.5x get ±10%, and 2.8x and above get
nothing. Short at 1x gets ±30%, 1.5x to 1.8x get ±10%, and 2x and above get nothing. The page says so before a trader opens at a
leverage the watchtower cannot cover: the open card runs the same check (`coverBand` in `client/src/zk/ladder-cover.ts`, with entry =
anchor = mark, no funding accrued, and Fmax = the market's lifetime headroom plus its refresh slack) and shows a warning when no bucket
passes.

## 6. Ladder format (version 2)

Binary, little-endian, made by `encodeLadder` and read by `decodeLadder`.

| Offset | Size | Field | Notes |
| --- | --- | --- | --- |
| 0 | 4 | magic | ASCII `RSWL` |
| 4 | 1 | version | 2 (version 1 held 256-byte proofs the program no longer takes, and is refused) |
| 5 | 1 | kind | 0 = seq-bound (phase 1). 1 = epoch-bound, reserved for phase 2 and refused by version 2 readers |
| 6 | 1 | cluster | 0 devnet, 1 mainnet, 2 localnet |
| 7 | 1 | reserved | 0 |
| 8 | 32 | programId | the `ringside_zk_perps` program |
| 40 | 32 | market | the position's market |
| 72 | 32 | account | the position (`ZkAccount` PDA) |
| 104 | 32 | owner | the position's owner, who signs the upload |
| 136 | 32 | watchtower | the key named in `set_refresher` |
| 168 | 32 | commitment | the position's commitment, as on chain |
| 200 | 4 | paramsVersion | u32, the position's snapshotted `params_version` |
| 204 | 2 | widthBps | u16, one of the position's `range_widths_bps` |
| 206 | 2 | stepBps | u16, 1 to `maxStepBps(widthBps)` |
| 208 | 2 | bandBps | u16, 1000, 2000 or 3000 |
| 210 | 2 | depth | u16, 1 to 10 (decision 3) |
| 212 | 2 | rangeCount | u16, 1 to 48, must equal the grid's length |
| 214 | 2 | reserved | 0 |
| 216 | 8 | firstSeq | u64, the seq of the first proof row; `firstSeq + depth <= 2^63` |
| 224 | 16 | anchor | u128, Q64.64 USD mark the grid is built around |
| 240 | 16 | iProof | u128, the funding index every proof was made at, below 2^80 |
| 256 | 16 | fmax | u128, the Fmax every proof binds, below 2^80 |
| 272 | 192 × depth × rangeCount | proofs | seq-major, then range ascending. Each proof is `a (48) ‖ b (96) ‖ c (48)` as `encodeProof` makes it |

The proof for seq `s` and range `r` is at `272 + ((s - firstSeq) × rangeCount + r) × 192` (`proofFor`). The ladder's id is
`sha256(encoded bytes)` in lowercase hex (`ladderHash`).

A reader refuses, with a stable error code: a body under 272 bytes or over the maximum (`short`, `too-large`); wrong magic, version,
kind, cluster or a non-zero reserved byte; a depth outside 1 to 10; a grid that is empty or whose length is not `rangeCount` (`grid`,
`ranges`); a body whose length does not match the header (`length`); `firstSeq + depth` past 2^63 (`seq`); an index or Fmax at or over
2^80. The encoder refuses the same, plus proofs of the wrong count or size and a commitment that is not 32 bytes.

Phase 1 seqs stay below 2^63. Phase 2 (section 11) tags its epochs from 2^63 up, so a phase 1 proof can never be replayed as a phase 2
one or the other way round.

## 7. Signed messages

The owner signs plain text with their wallet (`signMessage`). Both texts start with a line that never matches the sign-in text in
`keys.ts` ("Ringside private positions v1"), because that signature is the owner's key material; a test keeps it so.

Upload (`uploadMessage`):

```
Ringside watchtower: keep this position fresh
cluster: devnet
program: <program id>
watchtower: <watchtower key>
position: <account>
ladder: <sha256 hex of the encoded ladder>
refreshes: 10 from seq 41
band: +/-20%
issued: <unix seconds>
This lets the watchtower move this position's range using proofs you made. It cannot close, settle or move funds. Only sign it on a Ringside page.
```

Delete (`deleteMessage`):

```
Ringside watchtower: stop keeping this position fresh
cluster: devnet
program: <program id>
watchtower: <watchtower key>
position: <account>
issued: <unix seconds>
Only sign it on a Ringside page.
```

A message is accepted when `issued` is at most 60 s ahead of the watchtower's clock and at most 600 s old (`messageFresh`). The
watchtower rebuilds the text from the request and the ladder and checks the signature against that, so the client never sends the text.

## 8. Upload API (W PR3)

HTTPS behind Caddy, on the watchtower's own machine. No cookies, no accounts; every write is authorised by the owner's signature and the
on-chain entry.

| Method and path | Body | Answer |
| --- | --- | --- |
| `POST /v1/ladder` | the encoded ladder (`application/octet-stream`, at most `MAX_UPLOAD_BYTES`) with headers `x-ringside-issued` (unix seconds) and `x-ringside-signature` (base64 of the 64-byte ed25519 signature, as the faucet takes it) | `201` (`200` when it replaces one) `{"ladder": hash, "firstSeq", "depth"}` or `4xx {"error": code}` |
| `DELETE /v1/ladder/:account` | none; `x-ringside-issued`, `x-ringside-owner` (the owner wallet, base58), `x-ringside-watchtower` (the key the message names; needed only when you are deleting something that is no longer held, and only a key of ours counts) and `x-ringside-signature` over the delete message; at most as many per address as uploads | `204` for a good signature by the named owner, whether or not a ladder was stored; `401` for a bad, stale or missing signature or owner, and for a held ladder that belongs to someone else (the same answer for every case, so the API does not say which positions it covers) |
| `GET /v1/ladder/:account` | the owner's `x-ringside-issued` and `x-ringside-signature` over the log-read message (each read of an account must be signed later than the last one accepted for it, shared with the log read; signatures must be canonical base64), or the operator bearer token | `{"ladder": hash, "firstSeq", "depth"}` or 404 (for the operator or owner): `none`, or `set-aside` with `reason` and `at` when the ladder is held aside (section 10); `401` for anyone else, whether or not a ladder is held. No band, so the API does not publish the bucket |
| `GET /v1/info` | none | `{"cluster", "program", "watchtower", "version": 2, "maxBytes"}`, which the page checks before it builds |
| `GET /health` | none | the `monitor.ts` health answer |

Checks on upload, in this order, cheapest first, so junk never costs a proof verification or takes space:

1. Size at most `MAX_UPLOAD_BYTES`, then `decodeLadder` (format errors as above).
2. `cluster`, `programId` and `watchtower` equal the server's own.
3. `issued` is fresh, then the owner's signature over the rebuilt upload message verifies.
4. Caps: at most one ladder per account (a new upload replaces the old one), at most 20 positions per owner, at most 2,000 positions in
   total on devnet (ladders the chain currently reads as dead do not count towards these three), and at most 256 MB of ladders stored (`ZK_WATCHTOWER_MAX_STORED_MB`). Over a cap answers `429`. In a 10 minute window
   an owner may send 10 uploads and have 4,800 proofs checked, and a client address 30 uploads and 9,600 proofs; the same ladder sent
   again costs no proofs, and proofs are counted only once the upload has passed the chain checks. An owner with 20 of the largest ladders therefore needs more than one window.
5. On chain, read before the upload takes a place in the proof queue (4 reads at once, 32 waiting, 2 per client address; a read that
   takes over 10 s is `503 chain`): the account exists, is `Open`, its owner and market match the header, it was opened under the proofs the program accepts
   (otherwise `outdated`, before any proof is checked or any credit spent), and its commitment and `params_version` match.
6. The `ZkRefresher` entry for the account exists, names this watchtower and holds the same commitment and creation slot.
7. `widthBps` is one of the account's `range_widths_bps`.
8. The row for the account's seq is in the ladder: `firstSeq <= account.seq < firstSeq + depth`. A ladder built before the owner's
   own last refresh is still taken with the rows it has left; one that starts at a seq the account has not reached is refused.
9. `iProof` is within the market's slack of the funding index projected to now, and `fmax` equals `fmax_for(max_rate_per_hour,
   range_lifetime_secs) + slack` for the market now.
10. Every proof is the canonical encoding of its points and verifies against the refresh verifying key with public inputs built from chain (`commitment, C, E, Isnap, maint_bps,
    account, owner, params_version`), the header (`Inow = iProof`, `Fmax = fmax`) and the grid (`lo, hi` of its range, `seq` of its
    row). One bad proof refuses the whole ladder.

The store is a directory on the machine's data volume with one file per position, named by its account, holding the encoded ladder as
signed, and beside it the upload's signed `issued` time (it only moves forward), the slot the upload was taken at and the account's creation slot
(`created_slot`): a stored ladder applies to the account with that creation slot only. Writes are atomic (temp file, fsync, rename). It keeps
no IP address, signature or other request metadata. A file that no longer decodes at start-up is renamed aside, not served. A delete
removes the file at once, and a delete for a position with no ladder answers `204` too, so the API does not say which positions it
covers. A delete signed before the held ladder's upload time also answers `204` and deletes nothing, so a replayed delete cannot remove a
ladder uploaded after it; a retried delete is still `204`. A client whose clock ran fast when it uploaded may see its delete ignored for
up to a minute: retry it then, or `clear_refresher` on chain, which is enough on its own. An owner's delete is also kept after the ladder is gone, as `<account>.deleted` (the delete's signed time and the owner), so an upload signed at or before that delete is refused with `409 deleted` and cannot put the ladder back, across restarts too. A delete signed while the same owner's own upload of the account is being checked refuses that upload too; it is written to disk (once
per upload, and only after the chain has shown the signer owns the account) before the 204, so deletes from anyone else never write. A
`204` for a delete means it is on disk, or nothing of an upload signed before it is stored or can still be stored. While the upload's
chain read is pending the delete waits for it: at most 4 deletes wait on one upload, and past `deleteHoldMs` (10 s), on a failed read or
beyond those 4 the answer is `503` with `Retry-After`, and the owner retries. As with any delete of an account that holds nothing, one
answered when no upload was in flight is not kept: the same signed upload sent afterwards, within its 10 minutes, is taken. A later
upload by the owner stores the ladder and clears a kept delete. A ladder set aside by the scan loop is not kept this way, and an owner's
delete removes the set-aside copy too. Kept deletes are forgotten once no message signed before them is fresh.

Proofs are checked one ladder at a time and at most one upload per owner is pending. There are two queues of 8: the first holds uploads
for a position with no usable ladder, the second replacements, and every third job comes from the second while it waits. A full queue
answers `503 busy`. An upload for an account that does not exist fails at the chain read and never enters either.

While the program on chain does not match this build (section 10), uploads answer `503 retry` with `Retry-After`. While it cannot be
read, uploads are taken, but a position that looks outdated is answered `retry`, never `outdated`.

Error codes are short strings the page maps to words: the decoder's codes, then `cluster`, `program`, `watchtower`, `stale`,
`signature`, `cap`, `account`, `closed`, `owner`, `outdated` (opened under other proofs than the program accepts; it can only be
refunded, on the pilot page), `commitment`, `params`, `entry`, `width`, `seq`, `index`, `fmax`, `proof`, `chain`
(the RPC could not be read in time, `503`), `busy`, `deleted`, `changed` (paid plans: the same ladder sent again, whose held copy was removed by an older delete while its credits were being spent; send it again) and `retry` (try again later: the program does not match or could not be read, or a delete could not wait for its upload's chain read; `503` with `Retry-After`). Statuses: `400` format, `401` signature or time, `409` chain state, `413` size, `422`
proof, `429` cap.

## 9. Planner (W PR2)

A pure function, `planWatch({ watchtower, now, watched }) -> actions`, so it is tested without a chain. It reads public views like
the keeper's, plus the fields a refresh binds (seq, commitment, params_version, widths, funding index, max rate). For each stored ladder,
in this order, the first rule that applies decides:

"Drop" below is acted on only after the loop has confirmed it, and means removing the ladder for a finished position and setting it
aside otherwise (section 10).

1. **Drop** the ladder when the account is gone or not `Open` or `PendingClose`; it was opened under other proofs than the program
   accepts (`outdated`: nothing is ever sent for it); its owner, market, commitment or `params_version` differs from the ladder's; the refresher entry is gone, names another key or holds another commitment; or the ladder's width is not
   one of the position's.
2. **Skip** a `PendingClose` account. It cannot be refreshed. If its close is not filled within the keeper's usual time, the loop alerts
   the operator (keeper fill lag).
3. **Drop** when the ladder can never land again, checked before "due" so the trader hears early: Fmax for the market now differs from
   the ladder's `fmax` (the max rate was lowered), or the funding index, projected to now the way `accrue_funding` would, is more than
   the slack past `iProof` (or behind it). The loop alerts the trader to rebuild, and the operator when a market changed.
4. **Exhausted**: when `account.seq >= firstSeq + depth`, alert the trader and keep the row until it is replaced or dropped.
5. **Not due**: do nothing without a usable mark, or unless `needsRefresh` (client/src/zk/refresh.ts) says so, the same rule the page
   uses: the mark within 25% of the half-width of either edge, under 2 h of the range left, or the out-of-range clock started.
6. **Pick** the range whose centre is nearest the mark among those `rangeOnGrid` accepts at the mark now. When none does, the mark has
   left the band: alert. When the ladder starts at a later seq than the account's, alert ("ahead").
7. **Act**: one `refresh_delegated` with the proof of row `account.seq - firstSeq` for that range, `lo`, `hi`, `iProof`, and the
   market's price accounts in `remaining`.

A pass lists refreshes first, most urgent first: the out-of-range clock started, then the soonest expiry. Drops and alerts repeat every
pass while their cause holds; the loop sends each to the trader once per ladder hash and reason.

After a failed send the planner backs off for that account (5 s, then 15 s, then 30 s). `BadRange` means the mark moved between the pick
and the landing; the next pass simply picks again. `StaleMark` adds no backoff. A send that is not confirmed within 5 s adds no backoff either:
it is repeated only if a later read still shows the same seq and the refresh is still due. A duplicate send fails on seq and
costs only its fee.

The owner's own refresh uses up one seq. The ladder then continues from the next row, one step shorter, with no action needed.

## 10. Running it (W PR4)

`client/src/zk/watchtower-cli.ts`, compose service `zk-watchtower` in its own `watchtower` profile (the `zk` profile does not start it), same image as `zk-keeper` and
`zk-faucet`.

- **Its own key.** `/opt/ringside/zk-watchtower.json` on the host, mounted read-only at `/run/zk/watchtower.json` in this service only.
  It is a new key, never the keeper's or the faucet's. Each pass checks every watched market's authority; if it is the watchtower key the
  service logs why and exits with code 2. A path inside the repository is refused. If the file is missing on the host, compose refuses to
  create the container (`create_host_path: false`); it does not make a directory in its place.
- **About 0.5 SOL on the key**, topped up by hand. A stolen key can only send proofs traders uploaded, and spend that SOL.
- **Off unless `ZK_WATCHTOWER=1`** in `deploy/zk.env`; otherwise it logs one line and idles without reading the key.
- **Listeners.** Uploads on 8793 (section 8) and `GET /health` on 8794, both on the compose network only. The public route for the pilot
  page comes with the page change (W PR5).
- **Data.** Ladders are files in the `zk-watchtower-data` volume (section 8). The three committed verifying keys
  (`zk/spec/vkeys/`) are copied into the image under `/app/zk/`. The upload API also keeps `api-state.json` there: the last accepted read time per account, and the rate-limit windows per address, per owner and for wrong operator tokens, plus ladder hashes whose proofs failed. It is written at most about once a second after an accepted read (five seconds when only a rate-limit count changed), off the request thread, and again when the service stops; requests that change nothing (junk, 429) write nothing. Every write is atomic (temp file, fsync, rename, folder fsync) and owner-only. While the service runs the file is marked open; a start that finds it open (the last run died) refuses owner reads signed up to 60 s after that start, which covers any read mark lost in the last second. A delete's tombstone is not part of this file: it is written and fsynced before the delete is acknowledged. Addresses are kept as keyed hashes, never as addresses.
- **Which proofs.** The service reads `PROOF_VERSION` and `KEYS_FINGERPRINT` from its IDL and will not start without them, or if its
  three verifying keys do not have that fingerprint (computed as `zk/scripts/vk-common.mjs` does). `ZK_WATCHTOWER_VKEY` names the
  refresh key; the open and settle keys are read from the same folder. Rebuild the
  image with every program upgrade: a watchtower built before one no longer matches the program and halts.
- **The program on chain is read, not assumed** (`watchtower-live.ts`). On every pass the service reads the header of the program data
  account of `ZK_PROGRAM_ID` and the proof marker in it; the whole program is read only at start and after a new deploy (a new slot in
  the header). The marker must equal the IDL's.
  - **It differs:** nothing is sent, dropped or restored, uploads answer `503 retry`, `/health` turns 503, and the operator is alerted
    (`program-proof`). Stored ladders stay. A later failed read does not clear this.
  - **It cannot be read:** refreshes are still sent (the program refuses a wrong proof itself), but nothing is dropped or restored and no
    position is called `outdated`. The same alert is raised.
- **Finished positions are removed.** When the position is read with the ladder's own owner and commitment as `Closed`, `Forfeited` or
  `Done`, it can never open again, and its ladder is deleted.
- **Everything else is set aside, not deleted.** Any other drop reason could come from a bad read. It must hold, like the one above, on
  3 reads with at least 150 slots from first to last, each at a context slot no older than the one the upload was checked at. A
  set-aside ladder is put back when its own position reads healthy again and the caps have room. It is kept for 7 days at most: 20 per
  owner and 200 (32 MB) in all, the oldest going first when more are needed. An owner's delete removes it, and a newer upload replaces it.
- **RPC faults.** When two or more positions go missing between two reads, and they are more than half of those not already missing, the
  loop takes it for a fault: nothing is set aside while it lasts and the operator is alerted (`rpc-fault`). Restores and the removal of
  finished positions go on.
- **One ladder never stops the pass.** Refreshes are sent before anything is dropped or restored. A step that fails for one ladder (a
  full disk, a file that is gone) is logged, raises `pass-errors`, and is tried again; a missing file counts as already gone.
- **The page.** The pilot page mentions the watchtower (the warning of section 5) only when it is built with `VITE_ZK_WATCHTOWER=1`.
  Unset, which is the default, the page is unchanged. Set it only once a watchtower is running for that deployment.
- **Container.** Read-only root, no added capabilities, `no-new-privileges`, uid 1000, 512 MB and 128 processes, no published port. With
  `ZK_WATCHTOWER=1` it is healthy while `GET /health` answers 200; turned off, while its process runs.
- **Memory.** Only each ladder's header is held in memory; a proof is read from disk, and the file's hash checked, when it is sent. With
  2,000 ladders of the largest size (185 MB on disk) the process measured 144 MB resident after loading, 184 MB after 960 proof checks
  and 195 MB at peak, with 2 CPUs and outside a container. A pass over 2,000 due positions took under 300 ms before any send returned.
- **Restarts.** Saved read marks mean a read signature accepted before a restart is still refused after it. If the state file is missing (a first start, or the file was lost) or cannot be read, the service logs a warning when it is unreadable and refuses owner reads signed at or before one minute after the start, so no read accepted before the restart can be used again; the owner signs a later read. That cut-off is saved. Saved rate limits continue where they were, and windows that have ended are dropped.
- **One pass every 5 s** (`ZK_WATCHTOWER_INTERVAL_SECS`), in `watchtower-service.ts`:
  1. Read every covered position, its refresher entry and its market in batched `getMultipleAccountsInfo` calls, then the slot and its
     time (`watchtower-chain.ts`). A mark is usable only as the program would take it: an authority mark within `max_mark_age_slots`; a
     Pyth price that is ok, at most 120 s old and within the same slot age. Perps-priced markets are not served, as in the keeper.
  2. Plan with section 9.
  3. Send the due refreshes, most urgent first, at most `ZK_WATCHTOWER_MAX_SENDS` (20) per pass; the rest wait for the next pass. Each is
     one `refresh_delegated` signed only by the watchtower key, with a compute unit price of `ZK_WATCHTOWER_PRIORITY_FEE` micro-lamports
     (10,000; capped at 1,000,000; 0 turns it off). `ZK_WATCHTOWER_CONCURRENCY` (8) are in flight at once, one per position. The pass
     waits a few seconds for each confirmation; a send that never returns stops holding its position after 30 s. A failure backs that
     position off for 5, 15, then 30 s.
  4. Remove or set aside dead ladders (above), only the one the pass read: an upload that replaced it meanwhile stays. Restore those
     that are healthy again.
  A chain read that takes over 30 s is given up; the pass fails and the next one starts.
  5. Tell the trader once per ladder and reason. Until W PR6 these notices are only logged, with short ids.
- **Operator alerts** through `client/src/monitor.ts`, to `ZK_WATCHTOWER_WEBHOOK` (or `ALERT_WEBHOOK_URL`): the program not matching
  (`program-proof`); a suspected RPC fault (`rpc-fault`); ladder steps failing (`pass-errors`); a position's refresh failing or staying unconfirmed 3 times in a row; any forfeit of a watched position and any market whose max rate change dropped its ladders (each stays raised for an
  hour); the key under 0.2 SOL; due refreshes left waiting by the per-pass cap. `/health` answers 503 once no pass has finished for
  60 s (or 6 intervals).
- **Not yet alerted:** a refresh that lands later than 30 s, a `params_version` change (its ladders are still dropped), RPC lag. These
  come with W PR6.
- **Required before launch:** owners must be told when their cover ends (ladder used up, out of band or set aside), by a push notice or
  by a status the page shows. Today these notices only reach the service log, so a trader can believe a position is covered when it is
  not. The watchtower must not be offered to users until this exists.
- **Trader alerts** by web push only (W PR6), so no email or phone number is stored: refresh landed, coverage under 2 refreshes, mark out
  of band, ladder exhausted or dead, forfeit (claim within 7 days), and a closed position with 3 days left of its 30 to settle.
- The page wording says best effort: a watchtower that is down during a fast move can still cost a forfeit, because the grace is 1 to 2
  minutes.

### Runbook

1. Make the key on the operator's laptop, outside the repository: `solana-keygen new -o zk-watchtower.json`. Copy it to
   `/opt/ringside/zk-watchtower.json`, then `chown 1000:1000` and `chmod 400` it. Send it about 0.5 devnet SOL.
2. In `deploy/zk.env`, set `ZK_WATCHTOWER=1` (and `ZK_WATCHTOWER_WEBHOOK` for alerts). `ZK_RPC_URL` and `ZK_PROGRAM_ID` are shared with
   the keeper.
3. `docker compose --profile watchtower up -d zk-watchtower`. The log shows `watchtower up on :8793 (devnet, key AbCd.., N ladders)`.
4. Check it: `docker compose exec zk-watchtower node -e "fetch('http://localhost:8794/health').then(r=>r.text()).then(console.log)"`.
5. **A low-SOL alert:** top the key up. Refreshes fail without fees, and each failure backs off.
6. **A refresh keeps failing:** read the log line for that position's short id. A refused proof usually means the position moved on
   (its ladder is removed or set aside after a few reads); an RPC error clears by itself.
7. **A forfeit alert:** check whether the watchtower was down or backed off at that time (`docker compose logs zk-watchtower`). Tell the
   trader they can claim within 7 days.
8. **It exits with code 2:** its key is a market's authority. Make a new key (step 1); never reuse the keeper's.
9. **A ladder file renamed `.bad`:** it no longer decodes. That position is uncovered; the trader uploads again.
10. **To stop covering everyone:** set `ZK_WATCHTOWER=0` and run step 3 again. Ladders stay in the volume. Traders can still refresh by
    hand. To remove the container: `docker compose --profile watchtower down zk-watchtower`.
11. **An `outdated` alert:** expected once after a program upgrade, for positions opened before it; their owners refund them on the pilot
    page.
12. **A `program-proof` alert:** if the message says halted, nothing is refreshed: rebuild the image from the program's version and run
    step 3 (stored ladders stay), or check `ZK_RPC_URL` and `ZK_PROGRAM_ID`. If it says the program could not be read, refreshes go on;
    check the RPC endpoint and its limits.
13. **An `rpc-fault` alert:** check the RPC endpoint and that it serves the right cluster. If the positions really are gone, their
    ladders stay on disk, unused and outside the position caps, until enough other positions are covered to outnumber them, their owners
    delete them, or you delete their files.
14. **A `pass-errors` alert:** check free space on the data volume, then the log for the short ids.

### Key pool and public log (attack review, stage 3)

The attack review (13 Dec 2026) asked for two service-side changes, which need no program change:

- **Key pool.** `ZK_WATCHTOWER_KEYPAIRS` (comma separated) runs the watchtower with several keys, each covering at most `ZK_WATCHTOWER_MAX_PER_KEY` positions (default 100). `GET /v1/info` returns `watchtower`, a random key with room (null when every key is full), and `keys`, every key in use. The page delegates a new position to the key it is given and builds the ladder for that key; an upload for a full key is refused with 429 `key-cap`. A leaked key then reaches at most one key's positions, and no key's history lists every covered trader. Each key needs its own SOL; the low-SOL alert watches the lowest balance. Keys are added, not swapped: a ladder keeps its key, and a position on a removed key is dropped as `entry`.
- **Refresh log.** `GET /v1/log` is public as hourly counts per kind (uploads, replacements, deletes, refreshes, failures, drops), with no account, key or exact time. Lines (`?since=N&limit=M&account=A`: account, key, seq, range, a reason, the transaction signature of a sent refresh and an exact time) are served to the operator (`Authorization: Bearer ZK_WATCHTOWER_OPERATOR_TOKEN`) and, for one position, to its owner (`account=A` plus `x-ringside-issued` and `x-ringside-signature` over the log-read message); anything else is 401. A line never holds the owner wallet, an IP address, a proof or a ladder hash. The owner can match sent refreshes against the chain and see a gap where a due refresh is missing. The newest 5,000 lines are kept; every line is also appended to `refresh-log.jsonl` in the data folder, which is rotated at 5 MB or 30 days, keeping one earlier file.

## 11. Phase 2: `refresh_ladder` (W PR7)

A new instruction lets one set of proofs serve every refresh until the trader bumps an epoch, and keeps working once funding is on.

- The `ZkRefresher` entry gains `epoch: u64` and `lag_budget: u128`. The owner sets both; bumping the epoch kills every old proof.
- `refresh_ladder` runs `do_refresh` with `seq = 2^63 + epoch` in the public inputs instead of `a.seq`, accepts
  `index - i_proof <= slack + lag_budget`, and uses `Fmax = fmax_for(rate, lifetime) + slack + lag_budget`. No circuit or verifying key
  changes. `a.seq` is still incremented, so owner refreshes are unaffected.
- The ladder format uses kind 1, `firstSeq = 2^63 + epoch` and depth 1: one row of ranges, 7 to 48 proofs.

**Correction to the plan.** The plan calls a phase 2 ladder indefinite. It is indefinite only while funding is off. Once funding
accrues, a proof stays valid while `index - i_proof <= slack + L`, so its life is the lag budget `L`. At the pilot's maximum rate
(`maxRatePerHour 100_000_000`, which is `Fmax 2.4e9`, about 0.24% of notional for 24 h), a budget of 7 days adds about 1.68% of notional
to `Fmax`. A position then needs that much more margin above maintenance to be provable at all. PR7 should let the trader choose `L`
(1, 3 or 7 days) and the page should show the margin cost. After `L` the trader rebuilds from the current index.

## 12. Corrections to the plan

- **More ranges.** The plan estimated `20 × B / w + 1` ranges per seq (28 for 15% and ±20%, 16 for 40% and ±30%). With a safe step
  (90% of the limit), steps measured from each centre, and both band edges included, the grid has 32 and 20. The worst ladder is 48
  ranges, 480 proofs at depth 10 and 92 KB with 192-byte proofs. Proving time scales with that; W PR1 measures it.
- **Phase 2 is bounded by the lag budget**, section 11.
- **The ladder carries no range list.** The plan left this open. A fixed grid stops a builder from leaking side through which ranges it
  chose, and makes the upload checks mechanical.

## 13. PRs

| PR | What | Starts after |
| --- | --- | --- |
| 0 | This spec, `ladder.ts` (format, grid, messages) and its tests | now |
| 1 | Ladder builder: band choice, proving (injected prover), signed upload; worker and timing bench move to 5 | 0 |
| 2 | Planner (pure), section 9 | 0 |
| 3 | Store and upload API, section 8 | 0 |
| 4 | Scan loop, CLI, compose profile, operator alerts, runbook in this file | 2, 3 |
| 5 | Page: opt-in switch, coverage, top-up, revoke | 1, 3 |
| 6 | Trader web push | 4 |
| 7 | Program: `refresh_ladder` (section 11); goes through the outside audit | 0 |
| 8 | Builder and watchtower switch to epoch ladders; funded-market simulation | 7 |
| 9 | Self-hosted mode (the trader's own machine, with the opening) | 4 |
| 10 | Vault hook: built in V PR10 per the roadmap | 7 |

## 14. Risks and open questions

- A trader believing they are covered when they are not is the main risk; theft is not possible by design. The page must say what is
  covered ("about N refreshes within ±B") and push alerts must arrive before coverage ends.
- Phone proving time is unmeasured. A ±30% ladder on a 15% width is 480 proofs. The builder takes its prover as an argument so the page
  can run it in a worker; the worker, the timing bench and the offer to build on a laptop come with the page (W PR5), where the refresh
  wasm and zkey are served. The repository holds neither, so CI tests the builder with a fake prover plus the real verifier check in W PR3; with the proving files
  in `zk/build`, `zk-watchtower-current.test.mjs` also proves a ladder for real and uploads it.
- Coverage is narrow at pilot leverage (section 5): a 3x long, the pilot fixture's own position, cannot be covered at a 25% width. The
  page warns at open now (decided 14 Dec 2026). Later work: add a ±5% bucket (500 bps) so higher leverage gets some cover, with less
  room per ladder. That changes `BAND_BUCKETS_BPS`, the ladder format's allowed bands and the upload check, so it comes as its own PR.
- Lowering a market's `max_rate_per_hour` or replacing the verifying keys kills every ladder. The operator runbook needs a step to alert
  traders before such a change.
- Open: whether the upload caps (20 per owner, 2,000 in total) are right for devnet traffic. W PR3 makes them settings.
- Open: whether the planner should refresh slightly earlier than the page rule (for example at 35% of the half-width) to give the
  watchtower more room during fast moves. It costs ladder depth. W PR2 tests both against recorded marks.

## 15. Self-hosted mode (W PR9)

The same runner on the trader's own machine, for traders who would rather not depend on Ringside's watchtower or who want no band or
depth limit. It holds the opening of each position (account, market, position secret, salt, side, size) in a file sealed with a
passphrase (scrypt, then AES-256-GCM, `client/src/zk/watchtower-self.ts`). The position secret and salt are what `positionOpening`
(`client/src/zk/opening.ts`) gives for the account and its stored memo; no tool writes this file yet. It reads collateral, entry and funding snapshot from the chain
each pass, and proves the refresh it needs on demand instead of from an uploaded ladder. Ringside's own watchtower never takes an
opening; only this mode does, and only on the trader's machine.

- Range: the listed width nearest the current one, centred on the mark on the price grid; if the refresh check fails there, the
  narrowest width that passes. If none passes it alerts `unprovable`: only the owner can add collateral or close.
- Signing: the key the owner named with `set_refresher`, so it can move a range and nothing else. A position whose refresher or
  commitment does not match alerts `notDelegated` and is left alone.
- A position opened under other proofs than the program's alerts `outdated` and is never sent for. The IDL must name the proofs.
- Proving files: `zk/build/refresh_js/refresh.wasm` and `zk/build/refresh_final.zkey`, or `ZK_SELF_WASM` / `ZK_SELF_ZKEY`.
- Logging: short account ids only; secret-named env values are redacted (`installLogRedaction`).
- CLI: `node dist/zk/watchtower-self-cli.js seal --in openings.json --out openings.sealed`, then
  `ZK_SELF_PASSWORD=… node dist/zk/watchtower-self-cli.js run --rpc <url> --program <id> --openings openings.sealed --keypair <refresher.json>`.
- Self-hosted exits (T PR6) run on this runner once `fire_exit` (T PR1) is in the program, after the outside audit.

## 16. Paid plans (agents plan, A PR7)

With `credits` set in the API's deps, every ladder upload (a refresh plan) spends `perUpload` blind-signed credits from the
`Ringside-Credit` header, comma separated. Payment is the last check, so a ladder refused for any other reason costs nothing, and
every credit is checked before any is burned. A credit found already spent while burning stops the upload and is not refunded, as
for any service taking credits. The watchtower needs only the issuer's published public keys; credits tell it that a plan was paid
for, not who paid, and the refresh log records nothing about payment. The CLI loads the key list and the shared spent store once the
agents stack and this stack meet (the credits code lives in `client/src/credits`, A PR6); until then uploads stay free.
