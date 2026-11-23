import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { fetchLinkTitle } from "./link-title.mjs";

const host = "127.0.0.1";
const port = Number(process.env.FUSEN_PORT ?? 4173);
let activeTitleRequests = 0;
const assets = new Map([
  ["/", ["index.html", "text/html"]],
  ["/app.js", ["app.js", "text/javascript"]],
  ["/data.js", ["data.js", "text/javascript"]],
  ["/data-settings.js", ["data-settings.js", "text/javascript"]],
  ["/labels.js", ["labels.js", "text/javascript"]],
  ["/styles.css", ["styles.css", "text/css"]],
]);

createServer(async (request, response) => {
  const path = request.url?.split("?")[0];
  if (path === "/link-title") {
    const authority = request.headers.host;
    const localHost = authority === host + ":" + request.socket.localPort
      || authority === "localhost:" + request.socket.localPort;
    if (request.method !== "POST" || !localHost || request.headers.origin !== "http://" + authority) {
      response.writeHead(403).end();
      return;
    }
    const url = new URL(request.url, "http://" + authority).searchParams.get("url");
    let title = null;
    if (url && url.length <= 4000 && activeTitleRequests < 4) {
      activeTitleRequests++;
      try { title = await fetchLinkTitle(url); } catch { /* URL 表示に戻す */ }
      finally { activeTitleRequests--; }
    }
    response.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    response.end(JSON.stringify({ title }));
    return;
  }
  const asset = assets.get(path);
  if (!asset) {
    response.writeHead(404).end("Not found");
    return;
  }
  try {
    const [file, contentType] = asset;
    const content = await readFile(new URL(file, import.meta.url));
    response.writeHead(200, {
      "Content-Type": contentType + "; charset=utf-8",
      "Cache-Control": "no-cache",
    }).end(content);
  } catch (error) {
    console.error(error);
    response.writeHead(500).end("Unable to serve file");
  }
}).listen(port, host, () => {
  console.log(`Fusen: http://${host}:${port}/`);
});
