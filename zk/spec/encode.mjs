// Program-side encoding of 32-byte keys as two 128-bit big-endian field elements.
const toBig = (b) => b.reduce((a, x) => (a << 8n) | BigInt(x), 0n);

export function splitKey(bytes32) {
  if (bytes32.length !== 32) throw new Error('splitKey: need 32 bytes');
  const b = Uint8Array.from(bytes32);
  return [toBig(b.slice(0, 16)), toBig(b.slice(16))];
}

export function toBytes32BE(x) {
  if (typeof x !== 'bigint' || x < 0n || x >= 1n << 256n) throw new Error('toBytes32BE: out of range');
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) { out[i] = Number(x & 0xffn); x >>= 8n; }
  return out;
}
