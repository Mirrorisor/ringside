# AI agent access spec (A PR0)

Status: draft, for review. Written 14 Dec 2026 against main `6b7ec33`. Client and service code only; no program changes. Devnet only
until the legal view and the outside audit cover the credit issuer and the facilitator (decision 9).

AI agents get a local kit (SDK and MCP server) that trades private positions with a capped key, a hosted read-only MCP and API for
market data, and two ways to pay: **x402** for public data, and **blind-signed credits** for anything tied to a position. This spec fixes
which calls may carry a payment, the kit's tools, the facilitator's checks, the credit format, what each service logs, and devnet
prices.

Sources: the AI agent pay-per-use build plan and the attack review (Claude Docs, 13 Dec 2026), and the code at main.

## 1. What it protects against

A plain x402 payment is a public USDC transfer from the payer's wallet, with the payer's address in the payload. Neither the x402
specification nor Solana's x402 docs have a privacy design. If an agent paid per call for a position's refresh or relayed send, the
chain would tie its wallet to that position, undoing the fresh trading keys of the payouts spec. The design keeps two rules:

1. **No x402 payment on any call that names a position.** Those calls take credits.
2. **No position secret leaves the agent's machine.** Ringside's only new key signs credits and can reveal nothing.

It also limits what a talked-into or leaked agent can do, by trading only with keys whose limits the chain enforces.

## 2. Code facts the design rests on

At `6b7ec33`, `client/src`:

- No MCP server, x402 or API keys exist yet.
- The indexer's read API (`indexer/server.ts`) is limited per client IP, `DEFAULT_RATE_LIMIT = { windowMs: 60_000, max: 120 }`, in
  memory and fixed-window, so the limit is **per instance**.
- `txpolicy.ts` decodes a wire transaction, checks the fee payer and size (`decodeWire`) and simulates the fee payer's balance drop.
  `sponsor.ts` refuses any transaction in which the fee payer appears in an instruction. The x402 Solana exact scheme asks for the
  same rule.
- `relayer.ts` keys rate limits by a daily-rotating HMAC of the IP whose salt is never stored, and screens wallets through
  `httpScreen`. Its allowlist does not cover `ringside_zk_perps` yet (the payouts spec adds it).
- `budget.ts` `BudgetStore` has `countLastHour`, `spentToday` and `record`. It has no atomic "set if absent", which a burn needs
  (section 13).
- `zk/index.ts` exports key derivation, witnesses, `prove` and `encodeProof`, and the program calls. The kit calls these and never
  encodes a proof itself, so the BLS12-381 switch needs no kit change.

## 3. Which calls may carry a payment

The kit decides by an allowlist, not a denylist: an x402 payment is attached only to these calls.

| Call | Payment | Why |
| --- | --- | --- |
| Read API and hosted MCP market tools, within the free limit | None | Public data |
| Read API above the free limit, history and bulk calls | x402 exact | Public data; payer links to nothing private |
| `POST /credits/buy` | x402 exact | Buys a bundle; the issuer sees the payer, never the tokens |
| Watchtower refresh plans | Credits | Names a position |
| Relayed sends (open, refresh, close, settle, pool calls) | Credits | Names a position |
| Anything carrying an account address, commitment, proof or a signed `ringside_zk_perps` instruction | Credits or own fee | Names a position |

**Planned, not built.** The kit's x402 client is to be bound to the two paid hosts and paths above, and to pin the treasury and fee
payer, with any other `402 Payment Required` refused. Today `buildExactPayment` signs for whatever `payTo`, fee payer and memo the
caller passes; it holds only the cluster (devnet), the mint (USDC) and the amount (the spending limit). The shipped kit process has no
credits port and makes no x402 payment, so `buy_credits` answers "not set up".

## 4. Local agent kit (`@ringside/agent`)

An SDK and a stdio MCP server, open source, run on the agent's machine.

**Devnet only.** The kit refuses a mainnet configuration with any kind of key, its process refuses a mainnet RPC or one that is not the
cluster the secrets file names, and it signs nothing for a mainnet RPC.

**Keys** (decision 2): a passkey plan `ZkSession` key for a person's own agent, a mandate vault trader key for vaults, or a plain test
wallet. So far only the plain wallet is built. The master secret and passkey never reach the kit. Secrets live in a file outside the model's working folder,
readable by the kit process only.

**A separate spend wallet** pays x402 (**planned, not built**): the kit is to make it, tell the user to fund it, and refuse one that
owns a `ZkAccount` or is the session's USDC float. Until then, whoever wires up payments must not pay from the key that trades: that
links the payer to its positions on chain.

**Wallet advice.** Use a key made for the kit, holding little SOL (enough for a few opens' rent and fees) and only the USDC you are
ready to commit. The limits below are kept on this machine by the kit itself; what is in the wallet is the only limit nothing can pass.

**MCP tools.** Every tool returns results, never a secret, key, witness or proof.

| Tool | Does | Pays |
| --- | --- | --- |
| `markets` | Lists markets, marks, bands, funding, open interest, open counts | Free / x402 |
| `quote` | Leverage cap, fees and band for a tier and range width | Free |
| `open` | Builds the open proof locally and sends `request_open` | Own fee or credits |
| `refresh` | New range, refresh proof, send | Own fee or credits |
| `close`, `settle` | Request close; settle once filled | Own fee or credits |
| `refund` | Takes back the collateral of a position the program no longer accepts proofs for | Own fee |
| `positions` | The key's positions with ranges and health | Free (local plus public reads) |
| `buy_credits` | Buys one bundle (section 6) | x402 |
| `reclaim` | Closes a settled position's account and returns its SOL rent | Own fee |
| `credits` | Unspent credits and their expiry | Local |

**Guards.** A local spending guard mirrors the on-chain caps (session float, mandate limits) and refuses before sending. An optional
confirm-each-trade mode asks the user before every `open`, `close` and `refund`; it is on by default for a new kit. `buy_credits` always
asks. A question left unanswered for ten minutes counts as a no.

**With confirmation off, or a client that accepts every question, the limits below are all that holds the agent back.** And a model that
has shell access or can read files as the kit's user can read the secrets file and use the key without the kit, past every limit here.
Run the kit where the model cannot reach that file.

**One spending limit.** `guard.maxUsdcPerDay` (USDC base units, any rolling 24 hours; unset means the same as `maxOpenCollateral`)
covers every way the kit spends: the collateral and fee of an `open`, a `buy_credits` purchase, and every x402 payment the kit signs,
paid reads included (`buildExactPayment` takes the limit and signs nothing without one, for devnet and the USDC mint only). An amount
is reserved before anything is sent. It is given back only when nothing was certainly paid; a send or a payment that may have gone
through stays counted. A purchase finished later from a saved payment may be counted twice. `buy_credits` also has its own daily limit
in credits (`maxCreditsPerDay`, default 1,000). Both are kept in the data folder (`spend-guard.json`, `buy-guard.json`; default: the
secrets file's folder), and a file that cannot be read counts as the whole budget spent for opens and purchases.

**SOL.** `guard.maxLamportsPerDay` (default 50,000,000, that is 0.05 SOL) counts each transaction's fee before it is sent and each
open's account rent (about 0.0048 SOL). Opens stop 1,000,000 lamports short of it and refreshes 200,000 short, so closing and settling
still fit. Rent returned by `reclaim` is not credited back. Creating the key's USDC account again, after closing it, is not counted.

**Exits are never refused by the kit's own limit or record.** `close`, `settle`, `refund`, `reclaim`, and the `refresh` of a position,
are sent even when the SOL limit is used up, or the record is damaged, dated in the future or cannot be written. They are counted when
they can be, and the result and stderr carry a warning; so SOL spent on them can pass `maxLamportsPerDay`. Past the limit, or with a
record that cannot be read or written, a runaway loop is held per position (in the running process): 30 s after a failed try, one minute between refreshes,
and ten minutes for a refresh that is not yet needed (price in range and over an hour left). From 20 refreshes left in the day, each
refresh says how many remain; a refused or failed refresh says how long the position stays in range.

**The kit's settings are checked at start.** `markets` must list at least one market id, and the kit quotes and opens on no other.
`guard` needs `maxCollateralPerOpen`, `maxOpensPerDay` and `maxOpenCollateral`; a missing, malformed or unknown field stops the kit.
Without `authority` it warns that a market run by any key is accepted. One kit process per data folder: a second one refuses to start,
and a killed one's lock goes stale after 15 s. The record is kept for 30 days and refused while it holds an entry from the future, so
a clock that jumps forward and back does not reset it. A clock set forward and left there does.

**What is approved for an open.** The question names the market, side, size, range, collateral, open fee, the total the program takes
the rent and the price it opens near. The kit builds it from one read of the market and refuses (also when the price has since moved
further than the market's band) if the tier, fee, parameter version, market authority or USDC
mint differs after the yes, after proving, or just before sending. It proves under the approved parameter version and collateral, so
the program itself refuses a later change of tier or fee. It also simulates and refuses if the token account would lose more than the
approved total. Opens run one at a time. The day's open count, the open collateral and the USDC are reserved together before the send,
and kept through a timeout until the chain shows the account, or shows that the blockhash has expired and there is none.

What remains: `request_open` has no maximum argument, and the kit sees the chain only through its RPC. An RPC that lies, in the
market read and in the simulation, could matter for a market whose real tier and fee at that version differ from those shown while
their difference (the collateral) is the same. It could also report a landed open as expired and so free its reservation. Point the
kit at an RPC you trust, set `authority`, and keep no more in the kit's token account than you are ready to commit.

What the question does not say: the market's price source, close fee, forfeit penalty and funding rate. Whoever runs a market with an
on-chain mark sets its price, and can change the close fee and penalty, so list only markets you know.

**Openings, upgrades and prices.** The kit makes openings as the page does (`client/src/zk/opening.ts`). Before an open it reads the
program's proof version and key fingerprint and refuses unless they match its IDL. A position opened under other proofs is listed as
`outdated`; `refresh`, `close` and `settle` refuse it and `refund` returns its collateral. A close carries the market's price accounts.
With `authority` in the secrets file, the kit opens only on markets run by that key.

## 5. Ringside x402 facilitator

Ringside runs its own (decision 4), for x402 v2 `exact` with USDC on Solana. Packages pinned at `@x402/core`, `@x402/svm`,
`@x402/mcp`, `@x402/fetch` 2.34.0.

| Endpoint | Does |
| --- | --- |
| `GET /supported` | `{ x402Version: 2, kinds: [{ scheme: "exact", network: <cluster> }] }` |
| `POST /verify` | Runs the checks below, simulates, answers valid or the reason |
| `POST /settle` | Verifies again, co-signs as fee payer, sends, answers the signature |

**Checks**, each a refusal with a reason (reusing `decodeWire` and the sponsor's fee-payer verdict):

1. The fee payer is the facilitator and appears in no instruction.
2. Instructions are only compute budget (unit limit ≤ 200,000, price ≤ 25,000 micro-lamports), one SPL `TransferChecked` of the USDC mint, and one
   Memo.
3. The transfer goes to the treasury's USDC account for exactly the quoted amount.
4. The memo is the quote's nonce, and that nonce was never settled before (burned in the spent store, section 7).
5. Simulation shows the facilitator's balance drops by the fee only.
6. On mainnet, the paying wallet passes `httpScreen`.

**Fees.** The priority price cap is 25,000 micro-lamports a unit, so a settle costs at most 15,000 lamports; whether 0.001 USDC
covers that depends on the SOL price. A fee is added to the day's budget once the chain shows the transaction (landed or failed), so a
payment that never lands uses none of it. Sends still waiting for confirmation are therefore not yet counted, and the day can end
slightly over the budget. Paid reads and credit sales share one budget; a payment does not say which it is.

**Running it.** `RPC_URL` must be **one pinned node, never a load-balanced URL** (`api.devnet.solana.com` and most provider URLs are
balanced), with `--enable-rpc-transaction-history` and enough ledger to cover the history window (1 day by default,
`historyWindowMs`, `FACILITATOR_HISTORY_WINDOW_HOURS`). A payment left unresolved is declared dropped only from a clean "not found" on a node whose ledger
(`minimumLedgerSlot`) reaches back to the send slot, read twice; those reads are separate calls, so they must reach the same node.
The facilitator prints this rule at startup and then checks the node before it listens:

- It reads the node's identity (`getIdentity`) five times. Two different identities mean the URL reaches more than one node, and the start is refused.
- A host known to be a load-balanced pool is refused. `FACILITATOR_ALLOW_RPC_POOL=1` turns that refusal into a note, for devnet only; the identity check still runs.
- A history search the node refuses (transaction history not enabled) refuses the start.
- The oldest block the node keeps must be at least the history window old. A node that cannot report its oldest slot (`minimumLedgerSlot`) is refused.

The startup check is an early warning, not the only guard (P-H1). Every drop proof re-checks the node itself: `getIdentity` must still equal the
identity pinned at startup (read before the second status read and again at the end; a change answers `unconfirmed` and raises an alert), the
node's oldest slot must reach the send slot on both status reads, and the node must serve every block of the landing window. That is read
directly: `getBlocks` lists the window (send slot to the block at the last valid height plus the 150-block margin; one listing more than 4,096
blocks is not trusted), then every listed block is fetched with `getBlock(..., signatures)`, eight at a time, and searched for the signature
(found: the block is read again with each transaction's `meta`, and only `err == null` is paid; a transaction that failed on chain is final as failed and its nonce is released; no `meta` is no answer). Blocks are searched as they stream in, so only parents and heights are kept. A listed block that fails to fetch or has no signature list, a parent or height that does not follow the previous block,
or a last block short of the margin leaves the payment `unconfirmed` and the nonce held. The last status read comes after this scan. The proof is heavy (about 300 block reads), so it runs once at a time per record, a proof that ended unproven is not repeated for 30 s (`proofIntervalMs`), and at most 4 run at once (`maxConcurrentProofs`), one per payer, so a payer with many records signed on nearly expired blockhashes cannot take every slot; the cheap status read still runs on every retry, so a landed payment is collected at once. The service also treats a block with no signatures as no proof (`minBlockSignatures`).
**Mainnet needs an operator-run node.** A provider endpoint can fail over between the reads of one proof, which no client-side check can fully see.

**Stores.** The facilitator, the credit issuer and the indexer's paid reads need `FACILITATOR_REDIS_URL`, `ISSUER_REDIS_URL` or
`INDEXER_REDIS_URL` so several instances share one store. Without Redis a service starts only with `FACILITATOR_SINGLE_INSTANCE=1`,
`ISSUER_SINGLE_INSTANCE=1` or `INDEXER_SINGLE_INSTANCE=1`, and then keeps its state in files for exactly one process. In that mode the
facilitator also keeps burned nonces in a file beside `FACILITATOR_STATE_FILE`, so a restart does not forget them, and the issuer and the
indexer take a lock file that refuses a second process on the same state (the facilitator's fee budget file already did).
The lock (`<state file>.lock`, created exclusively) holds the host id, boot id, PID and an instance nonce. The holder keeps its heartbeat by
touching the lock file's mtime every few seconds; it never rewrites the file. A lock is stale when its mtime is older than 15 s
(`RINGSIDE_LOCK_STALE_SECONDS`), whatever its PID is, so a container restart that reuses PID 1 is not refused. A stale takeover is serialized by an exclusive
takeover file (a dead starter's leftover is cleared by exactly one starter), and a fresh lock from another host refuses the start (two hosts must not
share one state directory). The lock is released on exit, SIGTERM and SIGINT. After a `kill -9` or an OOM kill the next start waits for the lock to go
stale (up to 15 s). The facilitator takes the lock before it reads any state, and every write to the spent file, the pending file, the fee budget and the
attempt log first checks that the lock still names this process (host id, boot id, PID, nonce): a holder that was paused past the stale time (SIGSTOP, a VM
pause) and resumed writes nothing and exits. A pause between that check and the write itself is not fully covered: a write that stalls (a hung disk) while a second process starts on the same directory can still replace the successor's file, and is noticed right after. **File mode must stay single-instance under a supervisor that never runs two processes on one directory**; several instances use Redis, where this gap does not exist. File stores need local,
non-shared storage, and clocks within a few seconds of each other if the state directory is shared at all (it should not be).

**Unpaid-attempt cap.** The issuer's per-address cap on unpaid attempts (20 per 10 minutes) is counted in the same store: Redis when
`ISSUER_REDIS_URL` is set, else `unpaid.json` beside the keys. Addresses are stored only as hashes keyed by a random salt that the store
makes for each day and drops afterwards; in file mode expired lines are dropped once they are two windows old. The table tracks up to
`MAX_TRACKED` (10,000) addresses. When it is full, an attempt from an address that is not tracked yet is counted under its IPv6 /48 (IPv4 /24)
bucket (cap 5 x) and under the /32 (IPv4 /16) bucket around it (cap 25 x), each bucket table bounded at 4 x `MAX_TRACKED`, so a flood from one prefix, or from
one large allocation, fills only its own buckets and cannot take the whole prefix table. Only when both tables are full does a large last-resort bucket
(250 x) count. An attempt counted under an overflow bucket also counts against the address's own cap (a shadow entry in its own bucket, kept
while there is room for twice `MAX_TRACKED` addresses), so the address keeps its count when the table has room again. An address that already has live attempts counts only against its own entry, never in a prefix bucket, so a flooded /16 locks out new addresses in it but not tracked clients. Only addresses and buckets with no live
attempt are evicted, oldest first, so filling the table does not reset a count that is live. Redis keeps an index sorted set per table (a reserve is O(log n),
no `SCAN`); `unpaid.json` is an append-only log (one line per attempt, replayed at start, rewritten when it has doubled). The Redis script needs one Redis
node: its keys are in different hash slots, so **Redis Cluster is not supported**. `RedisPending` (claims, pending payments) keeps an index of keys by
expiry, so the facilitator's sweep and the indexer need no `SCAN` (it reads the records in batches). The index is built from one `SCAN` when it is first missing, so during a rolling deploy drain old instances first (records an old instance writes after that have no index entry and are resolved only when touched), or run one `SCAN` after it. A damaged `*.pending.json` is now an error at read time, as the spent file is, not an empty store. A sweep still reads every record kept for the nonce's
7 days, resolved ones included, in batches; an index of open records only would remove that.

## 6. Credits

Blind RSA signatures, RFC 9474, variant **RSABSSA-SHA384-PSS-Deterministic** with 2,048-bit keys, as in Privacy Pass token type 2
(RFC 9578).

**Token.**

```
key_id  = SHA-256(issuer public key, SubjectPublicKeyInfo DER)          32 bytes
nonce   = random                                                        32 bytes
message = "ringside-credit-v1" ‖ cluster ‖ key_id ‖ nonce
credit  = key_id ‖ nonce ‖ signature(message)                            32 + 32 + 256 = 320 bytes
```

**Keys.** One key per calendar month (UTC). A credit sold in month M is valid until the end of month M+1. The issuer publishes all
live keys at `/.well-known/ringside-credit-keys.json` with their months. Each release pins the keys in `client/credits/pinned-keys.json`
(month, key_id and a hash over cluster, month, key_id and key). The kit and every verifier refuse a key that is not pinned, so the issuer
cannot hand one buyer a key of their own. The kit can also check the list against mirrors at other origins (`mirrors`), which must agree
key for key; and it still refuses a key that changes after it has been seen.

*Adding a month's key.* Before the month starts, the issuer makes the key (first use, or `KeyStore.getOrCreate`). Take the published entry
for it and append `pinEntry(cluster, publishedKey)` (from `client/src/credits/pinned.ts`) to `keys` in `pinned-keys.json`, compare the
key_id with an independent fetch, and ship a release. Wallets and services on older releases refuse the new key until they update, so
ship before the month turns. Keys for expired months can be dropped one month after their last sale.

**Buying.** The kit blinds a bundle of messages and sends `POST /credits/buy { bundle, blinded: [...] }` with an x402 payment. The issuer
checks the payment, signs each blinded message and returns the blind signatures; the kit unblinds, checks each and stores them. The
issuer learns the paying wallet and the bundle size, never the tokens.

*Unresolved purchases.* The kit saves each purchase (mode 600 wallet file) before paying. If the payment ends `unconfirmed` or the answer
is lost, the purchase is retried with the same payment on every `buy`, and its credits arrive once it lands. It is forgotten only when the
issuer refuses it for good and the buyer's own look at the chain (`paymentOutcome`, for which `rpcPaymentOutcome` is provided) finds
that it can never land: over 5 minutes old, blockhash expired, and no successful transaction with its nonce in the token account's
history, read back to before the purchase (a node that shows nothing that old, or nothing at all, proves no absence). Without that check the purchase stays saved. Code that wires `buy_credits` to the wallet must throw `BuyFailedError` (which
gives the daily limits back) only when the wallet no longer holds the purchase. Once a saved purchase has waited 10 minutes, a new purchase from the same issuer goes ahead beside it
on a new quote (one carried purchase per issuer; with two unresolved, `buy` pays nothing new). `abandonPurchases({ issuerUrl })` clears
purchases older than 8 days, when nothing can be collected any more; `force` is for an operator who has checked the payment on chain.

**Spending.** A service takes one credit per request in a header (`Ringside-Credit: base64`), checks the signature against a live key
and burns `SHA-256(key_id ‖ nonce)` in the spent store. A second spend is refused. A failed request does not refund the credit.

**Timing.** The kit spends a new bundle only after a minimum wait (open question 2), spreads spends with random delays, and opens a fresh
connection for each spend. The page and the kit's docs say plainly that devnet volume gives little cover.

**Costs per service** (proposed for devnet): one credit per watchtower refresh plan accepted, one credit per relayed transaction.

## 7. Services that take credits

| Service | Takes | Needs first |
| --- | --- | --- |
| Watchtower | Credits for refresh plans, in place of free devnet service | Watchtower phase 1 |
| Relayer | Credits for agent sends, in place of its free budget | The payouts spec's `ringside_zk_perps` allowlist |

The spent store is shared Redis: a burn is `SET key 1 NX EX <seconds to the key's expiry>`. A missing reply counts as spent.

## 8. Hosted read MCP and API

**Off by default, devnet only.** The indexer serves the read API only when `INDEXER_ZK_PROGRAM_ID`, `INDEXER_ZK_IDL` and
`INDEXER_RPC_URL` are all set; the hosted MCP also needs `INDEXER_HOSTED_MCP=1` and paid reads `INDEXER_PAID_READS=1` (either one
without the read API stops the start). With the read API on, the indexer asks the RPC for its genesis hash at start and does not start
if it names another cluster, or if `INDEXER_CLUSTER` does. If the RPC cannot be read, the indexer starts with these features off (503)
and everything else running, and turns them on once it answers devnet. It asks again every minute (`RINGSIDE_GENESIS_RECHECK_MS`):
another cluster turns them off at once, three failed reads in a row too. The facilitator and the credit issuer are separate processes
that do not start on anything but devnet, and stop settling and selling (`/verify` and `/settle` answer disabled, `/credits/buy` 503)
when a later check says the same. The issuer listens on 8794 unless `ISSUER_PORT` says otherwise. None of them is in
`deploy/docker-compose.yml`.

A market's `mark.slot` is the slot its price was set (an on-chain mark) or read (a feed); an on-chain mark older than the market's
`max_mark_age_slots` carries `stale: true`.

The read API and the hosted MCP serve market accounts only: no trade, wallet, leaderboard or position data.

Read-only (decision 8): market tools and unsigned transaction templates that the kit fills, proves and signs locally. It takes no
secret and accepts no signed position call. Free within the per-IP limit; x402 above it and for history (decision 6). Paths and an
`llms.txt` are listed in an OpenAPI file in A PR3.

Built (A PR8): the indexer serves the hosted read MCP at `POST /mcp` when `INDEXER_HOSTED_MCP=1` (needs the agent read API).
One JSON-RPC message in, one out, no session. Tools: `markets`, `market` and `tx_template` (`request_open`, `refresh`,
`request_close`, `settle`, `set_refresher`; the program, the public accounts filled in, and what the kit adds on the trader's
machine). Any argument named like a secret, proof, signature or position is refused before payment is looked at. Over the free
limit, a call carries x402 in `params._meta["x402/payment"]`; an unpaid one returns a tool error with
`_meta["x402/payment-required"]`, and a paid one returns `_meta["x402/payment-response"]`. `/mcp` takes bodies up to 32 KB; over the
limit it answers 429 to everything but a tool call that can be paid for.

**Paid calls.** A call is read first and charged second, so one that cannot be answered costs nothing. Before anything is stored for a
payment, the facilitator's `/verify` checks it; a payment it refuses or cannot check leaves no claim, and so does one refused for
lack of fee budget on its first try. Each address has a cap on payments offered and not served (20 in 10 minutes, then 429).

## 9. What each service logs

| Service | Keeps | Never keeps |
| --- | --- | --- |
| Read API, hosted MCP | Salted daily IP key, path, status | Raw IP |
| Facilitator | Settled payment signature, amount, payer, nonce | Anything about what was bought beyond the price |
| Credit issuer | Payment signature, bundle size, key month | Blinded messages after signing; any token |
| Watchtower, relayer | Burned credit hashes until expiry; the request itself, as today | Which connection a credit came from; IP (payouts spec, section 10) |

No service joins its log with another's. A PR9 test checks that no log line holds both a payment signature and a burned hash.

## 10. Devnet prices (proposed)

Devnet USDC, worth nothing (decision 7): a bundle of 100 credits for 1 USDC; a paid read call for 0.001 USDC. Mainnet prices are set
before mainnet.

## 11. Decided changes from the attack review

Agent keys are the risk the review names: a leaked mandate agent key gives the holder every trade the mandate allows. So the kit takes
vault trader keys with a short life and a daily cap below the mandate, and keeps them in the secrets file, never in the model's context.
Anonymous credits pay for services, not positions, so they make hedging against a vault no easier.

## 12. Decisions built in, and what stays open

Decided 13 Dec 2026: secrets stay on the agent's machine (1); session keys or vault trader keys, a plain wallet on devnet only (2);
blind credits for anything tied to a position (3); Ringside runs its own facilitator (4); x402 v2 exact first, upto later (5); market
data free within the per-IP limit, paid above it (6); devnet USDC with token prices (7); hosted MCP read-only plus templates (8);
devnet until the legal view and the audit (9).

Open, not decided here:

1. **Mainnet prices**, per credit bundle and per paid read call.
2. **The minimum wait** between buying a bundle and its first spend.
3. **A second place to publish credit keys**, so a buyer can compare beyond Ringside's own server (for example pinned to Arweave each
   month).
4. **Unspent credits**: whether they can be refunded, and whether the legal view treats them as stored value.
5. **x402 over MCP with Solana payments** has no published example; A PR8 must prove it works with `@x402/mcp` 2.34.0 before the hosted
   MCP takes payments.
6. **MPP sessions** could replace credits for metered public data if they reach Solana; not for position-linked services.

**Before a service is switched on** (devnet), still to do, none of it built:

- Serve the agent read API from its own indexer process, apart from the live feed.
- Use Redis for every store; file mode is for one process and for trying things out.
- Give the facilitator one pinned node of your own, keep little SOL in its fee payer, and alert on `daily_budget`.
- Give each service its own memory limit and the hardening the compose services have.
- Credits: pin the month's key and ship that release before the month starts, and decide the minimum wait between buying a credit and
  spending it (0 today, so timing can join a purchase to a first spend).

## 13. Corrections to the plan

- The plan reuses `RedisBudget` as the spent-token store. `BudgetStore` has no atomic set-if-absent, so two services could both accept
  one credit. A burn needs a new store method on `RespClient`, `SET ... NX EX` (section 7).
- The plan calls the free tier "today's per-IP limit". The limit is per indexer instance and in memory, so two instances double it. The
  paid tier's counting should move to the shared Redis store.
- The plan's rule "a call that names a position never carries an x402 payment" is enforced here by an allowlist of paid paths, not by
  spotting position calls, so a new position call is safe by default.
