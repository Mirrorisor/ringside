// Web Worker entry for the private page's prover. See prover-worker-core.ts.
import { prove } from "./prove.js";
import { makeProverHandler, type ProverRequest } from "./prover-worker-core.js";

const handle = makeProverHandler(prove);
const ctx = self as unknown as { onmessage: (ev: { data: ProverRequest }) => void; postMessage: (m: unknown) => void };
ctx.onmessage = async (ev) => { ctx.postMessage(await handle(ev.data)); };
