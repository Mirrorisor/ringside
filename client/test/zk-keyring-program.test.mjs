// Client side of the on-chain keyring (plan PR 4): PDA, instruction builders against the IDL, and the
// account decoder against the IDL's own coder.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  zkProgram, keyringPda, decodeKeyring, initKeyringIx, putKeyringEnvelopeIx, removeKeyringEnvelopeIx,
  setKeyringSecretsIx, rekeyKeyringIx, closeKeyringIx, KEYRING_ACCOUNT_SPACE,
} from "../dist/zk/program.js";
import { BN } from "../dist/perps/anchor.js";

const idl = JSON.parse(readFileSync(new URL("../../target/idl/ringside_zk_perps.json", import.meta.url)));
const programId = new PublicKey(idl.address);
const owner = Keypair.generate().publicKey;
const provider = { connection: {}, publicKey: owner, wallet: { publicKey: owner } };
const program = zkProgram(provider, programId, idl);
const keyring = keyringPda(programId, owner);

const fill = (n, v) => new Uint8Array(n).fill(v);
const envelope = (kind, id, v) => { const e = fill(105, v); e[0] = kind; e.fill(id, 1, 33); return e; };
// The program's coder works on the camelCase form of the IDL: initKeyring, expectedVersion, zkKeyring.
const decoded = (ix) => program.coder.instruction.decode(ix.data);
const metas = (ix) => ix.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]);
const bytes = (a) => Uint8Array.from(a);

test("keyring PDA is [\"zkkeyring\", owner]", () => {
  assert.equal(keyring.toBase58(), PublicKey.findProgramAddressSync([Buffer.from("zkkeyring"), owner.toBuffer()], programId)[0].toBase58());
  assert.notEqual(keyringPda(programId, Keypair.generate().publicKey).toBase58(), keyring.toBase58());
});

test("the IDL has the six keyring instructions and the account", () => {
  const names = idl.instructions.map((i) => i.name);
  for (const n of ["init_keyring", "put_keyring_envelope", "remove_keyring_envelope", "set_keyring_secrets", "rekey_keyring", "close_keyring"]) {
    assert.ok(names.includes(n), n);
  }
  assert.ok(idl.accounts.some((a) => a.name === "ZkKeyring"));
});

test("initKeyringIx: owner signs and pays, arguments round trip", async () => {
  const salt = fill(32, 1), secrets = fill(106, 2);
  const envelopes = [envelope(2, 0, 3), envelope(1, 7, 4)];
  const [ix] = await initKeyringIx(program, { owner, salt, secrets, envelopes });
  assert.equal(ix.programId.toBase58(), programId.toBase58());
  assert.deepEqual(metas(ix).slice(0, 2), [[owner.toBase58(), true, true], [keyring.toBase58(), false, true]]);
  const d = decoded(ix);
  assert.equal(d.name, "initKeyring");
  assert.deepEqual(bytes(d.data.salt), salt);
  assert.deepEqual(bytes(d.data.secrets), secrets);
  assert.deepEqual(d.data.envelopes.map(bytes), envelopes);
});

test("the other builders: owner signs, the keyring is writable, arguments round trip", async () => {
  const [put] = await putKeyringEnvelopeIx(program, { owner, expectedVersion: 11n, envelope: envelope(1, 9, 5) });
  assert.equal(decoded(put).name, "putKeyringEnvelope");
  assert.equal(decoded(put).data.expectedVersion.toString(), "11");
  assert.deepEqual(bytes(decoded(put).data.envelope), envelope(1, 9, 5));

  const [rm] = await removeKeyringEnvelopeIx(program, { owner, expectedVersion: 12n, kind: 1, id: fill(32, 9) });
  assert.equal(decoded(rm).data.expectedVersion.toString(), "12");
  assert.deepEqual([decoded(rm).data.kind, bytes(decoded(rm).data.id)], [1, fill(32, 9)]);

  const [set] = await setKeyringSecretsIx(program, { owner, expectedVersion: 7n, secrets: fill(106, 8) });
  assert.equal(decoded(set).data.expectedVersion.toString(), "7");
  assert.deepEqual(bytes(decoded(set).data.secrets), fill(106, 8));

  const [rekey] = await rekeyKeyringIx(program, { owner, expectedVersion: 3n, salt: fill(32, 4), secrets: fill(106, 5), envelopes: [envelope(2, 0, 6)] });
  const r = decoded(rekey).data;
  assert.equal(r.expectedVersion.toString(), "3");
  assert.deepEqual([bytes(r.salt), bytes(r.secrets), r.envelopes.map(bytes)], [fill(32, 4), fill(106, 5), [envelope(2, 0, 6)]]);

  for (const ix of [put, rm, set, rekey]) {
    assert.deepEqual(metas(ix), [[owner.toBase58(), true, false], [keyring.toBase58(), false, true]]);
  }
  const [close] = await closeKeyringIx(program, { owner, expectedVersion: 13n });
  assert.equal(decoded(close).name, "closeKeyring");
  assert.equal(decoded(close).data.expectedVersion.toString(), "13");
  assert.deepEqual(metas(close), [[owner.toBase58(), true, true], [keyring.toBase58(), false, true]]);
});

test("builders refuse wrong sizes before anything is signed", async () => {
  await assert.rejects(initKeyringIx(program, { owner, salt: fill(31, 1), secrets: fill(106, 2), envelopes: [envelope(2, 0, 3)] }), /salt/);
  await assert.rejects(initKeyringIx(program, { owner, salt: fill(32, 1), secrets: fill(105, 2), envelopes: [envelope(2, 0, 3)] }), /secrets/);
  await assert.rejects(initKeyringIx(program, { owner, salt: fill(32, 1), secrets: fill(106, 2), envelopes: [] }), /1 to 6/);
  await assert.rejects(initKeyringIx(program, { owner, salt: fill(32, 1), secrets: fill(106, 2), envelopes: Array.from({ length: 7 }, (_, i) => envelope(1, i + 1, 0)) }), /1 to 6/);
  await assert.rejects(putKeyringEnvelopeIx(program, { owner, expectedVersion: 0n, envelope: fill(104, 1) }), /envelope/);
  await assert.rejects(removeKeyringEnvelopeIx(program, { owner, expectedVersion: 0n, kind: 1, id: fill(31, 1) }), /id/);
});

test("decodeKeyring reads what anchor's coder writes", async () => {
  const acct = {
    owner, version: new BN(5), salt: Array.from(fill(32, 1)), secrets: Array.from(fill(106, 2)),
    envelopes: [Array.from(envelope(2, 0, 3)), Array.from(envelope(1, 7, 4))], bump: 254, _reserved: Array(64).fill(0),
  };
  const enc = await program.coder.accounts.encode("zkKeyring", acct);
  const data = new Uint8Array(KEYRING_ACCOUNT_SPACE);
  data.set(enc);
  const disc = idl.accounts.find((a) => a.name === "ZkKeyring").discriminator;
  const k = decodeKeyring(data, disc);
  assert.equal(k.owner.toBase58(), owner.toBase58());
  assert.equal(k.version, 5n);
  assert.deepEqual([k.salt, k.secrets], [fill(32, 1), fill(106, 2)]);
  assert.deepEqual(k.envelopes, [envelope(2, 0, 3), envelope(1, 7, 4)]);
  assert.equal(k.bump, 254);
  assert.equal(KEYRING_ACCOUNT_SPACE, 885, "discriminator, fields, six envelopes and 64 reserved bytes");

  assert.throws(() => decodeKeyring(data.slice(0, KEYRING_ACCOUNT_SPACE - 1)), /too short/);
  const other = data.slice(); other[0] ^= 1;
  assert.throws(() => decodeKeyring(other, disc), /not a keyring/);
  const none = data.slice(); none.fill(0, 8 + 32 + 8 + 32 + 106, 8 + 32 + 8 + 32 + 106 + 4);
  assert.throws(() => decodeKeyring(none, disc), /count/);
});
