# Cheaper positions: what is on, and the switches

Compute figures are from a local validator (`docs/measurements/`). Nothing here has been run on devnet.

## On without a switch

- **Settle and reclaim rent in one transaction** (page): one signature. Only when the combined transaction simulates cleanly, the public feed
  is complete and shows nothing for the account, and the page, signed in to the social service, reads that the account is not shared privately.
  Otherwise the page settles alone and keeps "reclaim rent". A share made from another device after that read is not seen.
- **Measured compute limits** on proof transactions, on Authority and Pyth markets; others keep 400,000. They change no fee unless a priority
  fee is set.

## Off until switched on

With keeper batching on, a batch that certainly did not land is sent action by action; one with an unknown outcome is not sent again in that pass.

| Switch | Where | Effect |
| --- | --- | --- |
| `VITE_ZK_PRIORITY_FEE` | page build | priority fee in micro-lamports per compute unit |
| `ZK_KEEPER_BATCH=1` | keeper (`zk.env`) | due fills (Authority markets) share legacy transactions, at most 8; sweeps share their own, never with fills |
| `ZK_KEEPER_V1=1` | keeper (`zk.env`), with batching on | shared transactions go as v1, at most 12 actions |
| `SPONSOR_ACCEPT_V1=1` | sponsor | also sponsors v1 transactions, under the same caps |
| `RELAYER_ACCEPT_V1=1` | relayer | also relays v1 transactions, under the same caps |

The x402 facilitator refuses v1 and has no switch.

In the code but called by nothing: batched delegated refreshes (`client/src/zk/refresh-batch.ts`) and the page's v1 format choice
(`client/src/zk/page/txversion.ts`).

## Before turning v1 on

1. Confirm SIMD-0385 is active on the cluster: `solana feature status txv1aq4pp281K9um3tnPgkfX8UqtFT6wcVW3hNezGLL -u devnet`.
2. These read blocks or transactions with `maxSupportedTransactionVersion: 0`, which fails on a v1 transaction: the facilitator's `getBlock`,
   `client/src/indexer/signers.ts` and `client/src/copy/confirm.ts`. The facilitator's reads whole blocks, so anyone's v1 transaction affects it
   once v1 is live, whatever these switches say.
3. Send one v1 keeper batch on devnet and check its logs are not cut off.
