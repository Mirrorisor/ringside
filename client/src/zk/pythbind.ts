/**
 * Binds a Hermes reply to its signed binary. Browser-safe: used by the keeper (pythpush.ts) and by the /private page (page/pythfill.ts).
 */
import { parseAccumulatorUpdateData, parsePriceFeedMessage } from "@pythnetwork/price-service-sdk";
import type { HermesHistory } from "./filltarget.js";

type HermesReply = Awaited<ReturnType<HermesHistory["getPriceUpdatesAtTimestamp"]>>;

/**
 * Replaces a Hermes reply's `parsed` with what its binary (the Wormhole-signed accumulator update that gets posted) says for `feedHex`, so a
 * filler or defender decides on exactly the bytes it posts. Throws when the binary does not decode or carries no message for the feed.
 */
export function bindToBinary(reply: HermesReply, feedHex: string): HermesReply {
  const want = feedHex.toLowerCase().replace(/^0x/, "");
  const b64 = reply.binary?.data?.[0];
  if (!b64) throw new Error("Hermes reply without binary data");
  const { updates } = parseAccumulatorUpdateData(Buffer.from(b64, "base64"));
  for (const u of updates) {
    let m;
    try { m = parsePriceFeedMessage(u.message); } catch { continue; } // another message type
    if (m.feedId.toString("hex") !== want) continue;
    return {
      binary: { data: [b64] },
      parsed: [{
        id: want,
        price: { price: m.price.toString(), conf: m.confidence.toString(), expo: m.exponent, publish_time: Number(m.publishTime.toString()) },
        metadata: { prev_publish_time: Number(m.prevPublishTime.toString()) },
      }],
    };
  }
  throw new Error("Hermes binary has no price message for the feed");
}
