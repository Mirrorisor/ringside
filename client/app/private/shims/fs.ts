// Browser stand-in for Node's `fs` when @arcium-hq/client imports it (it only reads circuit files in Node tooling).
const unavailable = () => { throw new Error("fs is not available in the browser build"); };
export const readFileSync = unavailable;
export default { readFileSync };
