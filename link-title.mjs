import { lookup } from "node:dns/promises";
import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import { BlockList, isIPv4 } from "node:net";
import data from "./data.js";

const { taskLink } = data;

const privateAddresses = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 3],
]) privateAddresses.addSubnet(address, prefix);

export async function fetchLinkTitle(value) {
  const signal = AbortSignal.timeout(3000);
  let url = taskLink(value);
  for (let remaining = 4; remaining > 0; remaining--) {
    if (!url || url.port || url.username || url.password) return null;
    const { address } = await lookup(url.hostname, { family: 4 });
    if (!isIPv4(address) || privateAddresses.check(address)) return null;
    signal.throwIfAborted();

    const get = url.protocol === "https:" ? httpsGet : httpGet;
    const response = await new Promise((resolve, reject) => {
      // 検証済みのアドレスで接続し、TLS の証明書は URL のホスト名で検証する。
      get(url, {
        agent: false,
        family: 4,
        lookup: (_hostname, _options, callback) => callback(null, address, 4),
        signal,
        headers: { Accept: "text/html" },
      }, resolve).on("error", reject);
    });
    const location = response.headers.location;
    if ([301, 302, 303, 307, 308].includes(response.statusCode) && location) {
      response.destroy();
      url = taskLink(new URL(location, url).href);
      continue;
    }
    const type = response.headers["content-type"] ?? "";
    if (response.statusCode !== 200 || !/^text\/html\b/i.test(type)) {
      response.destroy();
      return null;
    }
    const charset = type.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1];
    let decoder;
    try { decoder = new TextDecoder(charset); } catch { decoder = new TextDecoder(); }
    let html = "";
    let bytesLeft = 128 * 1024;
    for await (const chunk of response) {
      html += decoder.decode(chunk.subarray(0, bytesLeft), { stream: true });
      const head = html.replace(/<!--[\s\S]*?(?:-->|$)|<script\b[^>]*>[\s\S]*?(?:<\/script\s*>|$)/gi, "");
      const title = head.match(/<title(?:\s[^>]*)?>([^<]*)<\/title\s*>/i)?.[1]?.trim();
      if (title) return title.slice(0, 400);
      bytesLeft -= chunk.length;
      if (bytesLeft <= 0 || /<\/head\s*>/i.test(head)) break;
    }
    return null;
  }
  return null;
}
