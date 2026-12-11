// Writes zk/spec/test-params.json (Ruling R1). Program id comes from the gitignored dev keypair
// target/deploy/ringside_zk_perps-keypair.json (Ruling R2); only its public key is recorded.
import fs from 'node:fs';
import path from 'node:path';
import { Keypair } from '@solana/web3.js';
import { repoRoot, zkRoot } from './common.mjs';

const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'target/deploy/ringside_zk_perps-keypair.json'), 'utf8'))));
const mark = 1n << 64n;
const widths = [1500n, 2500n, 4000n];
const s = (x) => x.toString();
const params = {
  note: 'DEV test parameters shared by the JS fixtures and the Rust tests (Ruling R1). All integers are decimal strings.',
  programId: kp.publicKey.toBase58(),
  marketId: '1',
  ownerSeed: Array.from({ length: 32 }, () => 9),
  mintSeed: Array.from({ length: 32 }, () => 5),
  accountId: '1',
  mark: s(mark),
  fundingIndex: '0',
  ratePerHour: '0',
  maxRatePerHour: '100000000',
  rangeLifetimeSecs: '86400',
  Fmax: s((100000000n * 86400n) / 3600n),
  refreshSlackSecs: '120',
  FmaxRefresh: s((100000000n * 86400n) / 3600n + (100000000n * 120n) / 3600n), // lifetime headroom + refresh slack
  tiers: ['100000000', '1000000000', '10000000000'],
  openFee: '1000000',
  closeFee: '500000',
  keeperReward: '1000000',
  forfeitPenaltyBps: '1000',
  maintBps: '1000',
  maxLev: '5',
  maxNotional: '50000000000',
  maxPayoutMult: '10',
  rangeWidthsBps: widths.map(s),
  graceSlots: '300',
  fillDelaySlots: '10',
  claimWindowSecs: '604800',
  settleWindowSecs: '2592000',
  bandBps: '100',
  maxMarkAgeSlots: '150',
  minPrivatePositions: '5',
  oiInsuranceMultBps: '50000',
  openWindowSlots: '300',
  paramsVersion: '1',
  ranges: widths.map((w) => ({
    widthBps: s(w), lo: s((mark * (10000n - w)) / 10000n), hi: s((mark * (10000n + w)) / 10000n),
  })),
  bandLo: s((mark * (10000n - 100n)) / 10000n),
  bandHi: s((mark * (10000n + 100n)) / 10000n),
  ownerSecret: '1234567890123456789012345678901234567890',
  salt: '987654321098765432109876543210',
};
fs.writeFileSync(path.join(zkRoot, 'spec/test-params.json'), JSON.stringify(params, null, 2) + '\n');
console.log('make-params: programId', params.programId);
