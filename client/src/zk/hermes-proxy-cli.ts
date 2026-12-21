/**
 * The Hermes proxy's process (compose service `zk-hermes-proxy`): node dist/zk/hermes-proxy-cli.js
 *
 * Env (deploy/zk-hermes.env): PYTH_API_KEY, HERMES_URL (https only), ZK_HERMES_FEEDS (default: the pilot's SOL, BTC and ETH),
 * ZK_HERMES_PORT (default 8794, compose network only). HERMES_TRUSTED_PROXY (set by compose) names who may set X-Forwarded-For; when set,
 * no other peer is served. Without a key it still starts, says so, and refuses requests.
 */
import { allowedFeeds, createHermesProxy, hermesUpstream } from "./hermes-proxy.js";
import { trustedProxyFromEnv } from "./faucet-server.js";

const log = (m: string) => console.log(m);

async function main() {
  const apiKey = process.env.PYTH_API_KEY?.trim() || undefined;
  const feeds = allowedFeeds(process.env);
  const port = Number(process.env.ZK_HERMES_PORT?.trim() || 8794);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("ZK_HERMES_PORT is not a port");
  const proxy = process.env.HERMES_TRUSTED_PROXY?.trim();
  // Re-resolved often: until the name resolves (or after the proxy moves) requests are refused.
  const { trust } = await trustedProxyFromEnv(proxy, 5_000, log);
  const server = createHermesProxy({ apiKey, feeds, upstream: hermesUpstream(process.env.HERMES_URL), trustProxy: trust, requireProxy: !!proxy, log });
  server.listen(port, "0.0.0.0", () => log(`hermes proxy up on :${port}: ${feeds.size} feed(s)${apiKey ? "" : "; PYTH_API_KEY is not set, so requests are refused"}`));
  for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => { server.close(); process.exit(0); });
}
main().catch((e) => { console.error(e instanceof Error ? e.message.split("\n")[0] : "error"); process.exit(1); });
