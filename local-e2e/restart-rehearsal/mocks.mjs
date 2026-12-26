// Local stand-in for Hyperliquid's info endpoint (metaAndAssetCtxs). GET /set?SOL=150 changes a price.
import http from "node:http";
const px = { SOL: "150", BTC: "90000", ETH: "3000" };
http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  for (const [k, v] of u.searchParams) px[k] = v;
  const names = Object.keys(px);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify([{ universe: names.map((name) => ({ name, szDecimals: 2, maxLeverage: 20 })) }, names.map((n) => ({ markPx: px[n], midPx: px[n], oraclePx: px[n], prevDayPx: px[n], openInterest: "1000000", dayNtlVlm: "100000000", funding: "0" }))]));
}).listen(Number(process.argv[2] ?? 8898), "127.0.0.1");
