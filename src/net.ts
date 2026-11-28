import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";

const reservedAddresses = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["168.63.129.16", 32], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) {
  reservedAddresses.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) {
  reservedAddresses.addSubnet(address, prefix, "ipv6");
}
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

function bareHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

export function isPrivateOrLocalHost(hostname: string): boolean {
  const host = bareHostname(hostname);
  const family = isIP(host);
  if (family === 4) return reservedAddresses.check(host, "ipv4");
  if (family === 6) {
    return !globalV6.check(host, "ipv6") || reservedAddresses.check(host, "ipv6");
  }
  return !host.includes(".") || /\.(localhost|local|internal|lan|home\.arpa)$/.test(host);
}

export function assertSafeExternalUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("invalid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("enter a valid http(s) URL");
  }
  if (parsed.username || parsed.password) {
    throw new Error("invalid URL");
  }
  if (isPrivateOrLocalHost(parsed.hostname)) {
    throw new Error("private or local network address not allowed");
  }
  return parsed;
}

export async function resolvePublicAddresses(url: URL): Promise<LookupAddress[]> {
  const hostname = bareHostname(url.hostname);
  const family = isIP(hostname);
  const addresses = family ? [{ address: hostname, family }] : await lookup(hostname + ".", { all: true });
  if (!addresses.length || addresses.some(({ address }) => isPrivateOrLocalHost(address))) {
    throw new Error("private or local network address not allowed");
  }
  return addresses;
}

export function pinnedLookup(addresses: LookupAddress[]): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  };
}

type PublicRequest = Pick<RequestInit, "method" | "headers" | "signal"> & { body?: string };
type UrlPolicy = (url: string) => URL;

async function requestPublicUrl(url: URL, init: PublicRequest, headers: Headers): Promise<IncomingMessage> {
  const signal = init.signal ?? AbortSignal.timeout(10_000);
  const addresses = await lookupWithAbort(resolvePublicAddresses(url), signal);
  signal.throwIfAborted();
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  const wireHeaders = Object.fromEntries(headers);
  if (init.body !== undefined) wireHeaders["content-length"] = String(Buffer.byteLength(init.body));
  return new Promise((resolve, reject) => {
    const outbound = request(url, {
      agent: false,
      lookup: pinnedLookup(addresses),
      method: init.method,
      headers: wireHeaders,
      signal,
    }, resolve);
    outbound.once("error", reject);
    outbound.end(init.body);
  });
}

async function lookupWithAbort<T>(lookupResult: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: () => void = () => {};
  try {
    return await Promise.race([
      lookupResult,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason);
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export async function fetchPublicUrl(
  rawUrl: string,
  init: PublicRequest = {},
  policy: UrlPolicy = assertSafeExternalUrl,
  maxRedirects = 3
): Promise<Response> {
  let url = policy(rawUrl);
  const headers = new Headers(init.headers);
  headers.set("Accept-Encoding", "identity");
  for (let hop = 0; ; hop++) {
    const message = await requestPublicUrl(url, init, headers);
    const status = message.statusCode ?? 502;
    const location = message.headers.location;
    if (location && [301, 302, 303, 307, 308].includes(status)) {
      message.destroy();
      if (hop >= maxRedirects) throw new Error("too many redirects");
      const next = policy(new URL(location, url).href);
      if (next.origin !== url.origin) {
        for (const name of ["Authorization", "Cookie", "Referer", "X-API-Key"]) headers.delete(name);
      }
      url = next;
      continue;
    }
    const responseHeaders = new Headers();
    for (const [name, value] of Object.entries(message.headers)) {
      if (value !== undefined) responseHeaders.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
    const noBody = init.method === "HEAD" || [204, 205, 304].includes(status);
    if (noBody) message.resume();
    return new Response(noBody ? null : Readable.toWeb(message) as unknown as BodyInit, {
      status,
      headers: responseHeaders,
    });
  }
}

export function extractYouTubeId(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    const host = url.hostname.replace(/\.$/, "");
    const [section, videoId] = url.pathname.split("/").filter(Boolean);
    let id: string | null | undefined;
    if (host === "youtu.be") id = section;
    else if (/(?:^|\.)youtube(?:-nocookie)?\.com$/.test(host)) {
      if (section === "watch") id = url.searchParams.get("v");
      else if (["shorts", "live", "embed", "v"].includes(section)) id = videoId;
    }
    return id && /^[\w-]{11}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}
