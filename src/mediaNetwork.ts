import { createServer } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { assertSafeExternalUrl, fetchPublicUrl, pinnedLookup, resolvePublicAddresses } from "./net.js";

const videoHosts = [
  "youtube.com", "youtu.be", "youtube-nocookie.com", "twitch.tv", "kick.com",
  "vimeo.com", "dailymotion.com", "dai.ly", "rumble.com", "tiktok.com", "instagram.com",
  "facebook.com", "fb.watch", "x.com", "twitter.com", "reddit.com", "redd.it",
];

const mediaHosts = [
  ...videoHosts,
  "googlevideo.com", "ytimg.com", "vimeocdn.com", "ttvnw.net", "jtvnw.net", "twitchcdn.net",
  "kickcdn.com", "live-video.net", "dmcdn.net", "tiktokcdn.com", "tiktokcdn-us.com",
  "fbcdn.net", "cdninstagram.com", "twimg.com", "redditmedia.com",
];

// yt-dlp downloads its JavaScript solver from GitHub. The PO token provider uses
// Google's BotGuard endpoints through the same proxy.
const downloaderDependencies = new Set([
  "github.com", "api.github.com", "raw.githubusercontent.com", "release-assets.githubusercontent.com",
  "jnn-pa.googleapis.com", "www.gstatic.com",
]);

function matchesHost(host: string, domains: string[]): boolean {
  return domains.some((domain) => host === domain || host.endsWith("." + domain));
}

function isConfiguredHost(host: string): boolean {
  const hosts = (process.env.CUTSO_VIDEO_HOSTS ?? "").toLowerCase().split(",").map((value) => value.trim());
  return hosts.some((entry) => entry === host || (entry.startsWith("*.") && host.endsWith(entry.slice(1))));
}

function assertHttpsMediaUrl(rawUrl: string): URL {
  const url = assertSafeExternalUrl(rawUrl);
  if (url.protocol !== "https:" || url.port) throw new Error("Video URLs must use HTTPS on port 443.");
  return url;
}

export function isPlatformVideoUrl(url: URL): boolean {
  return matchesHost(url.hostname.replace(/\.$/, ""), videoHosts);
}

export function assertVideoSourceUrl(rawUrl: string): URL {
  const url = assertHttpsMediaUrl(rawUrl);
  const host = url.hostname.replace(/\.$/, "");
  if (!isPlatformVideoUrl(url) && !isConfiguredHost(host)) {
    throw new Error("This video host is not supported.");
  }
  return url;
}

function assertMediaDestination(rawUrl: string): URL {
  const url = assertHttpsMediaUrl(rawUrl);
  const host = url.hostname.replace(/\.$/, "");
  if (!matchesHost(host, mediaHosts) && !isConfiguredHost(host)) {
    throw new Error("This video host is not supported.");
  }
  return url;
}

export function fetchMediaUrl(url: string, init?: Parameters<typeof fetchPublicUrl>[1]): Promise<Response> {
  return fetchPublicUrl(url, init, assertMediaDestination);
}

let proxyUrl: Promise<string> | undefined;

export function getMediaProxyUrl(): Promise<string> {
  proxyUrl ??= new Promise<string>((resolve, reject) => {
    // yt-dlp uses CONNECT for HTTPS. Only the proxy resolves and connects to the target.
    const proxy = createServer((_req, res) => res.writeHead(403, { Connection: "close" }).end());
    proxy.on("connect", async (req, client, head) => {
      client.on("error", () => client.destroy());
      (client as Socket).setTimeout(30_000, () => client.destroy());
      try {
        const authority = req.url ?? "";
        if (!/^[a-z0-9.-]+:443$/i.test(authority)) throw new Error("Invalid media proxy destination");
        const rawUrl = `https://${authority}`;
        const dependency = downloaderDependencies.has(new URL(rawUrl).hostname);
        const url = dependency ? assertHttpsMediaUrl(rawUrl) : assertMediaDestination(rawUrl);
        const addresses = await resolvePublicAddresses(url);
        if (client.destroyed) return;
        const upstream = connect({
          host: url.hostname,
          port: 443,
          lookup: pinnedLookup(addresses),
          autoSelectFamily: true,
        });
        client.once("close", () => upstream.destroy());
        upstream.once("error", () => client.destroy());
        upstream.once("close", () => client.destroy());
        upstream.once("connect", () => {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length) upstream.write(head);
          upstream.pipe(client);
          client.pipe(upstream);
        });
      } catch {
        client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      }
    });
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", () => {
      proxy.unref();
      resolve(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}`);
    });
  }).catch((error) => {
    proxyUrl = undefined;
    throw error;
  });
  return proxyUrl;
}

export function ytDlpEnv(): NodeJS.ProcessEnv {
  return { ...process.env, NO_PROXY: "", no_proxy: "" };
}
