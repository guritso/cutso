import dns from "node:dns/promises";
import net from "node:net";

function isPrivateIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (
    [a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return true;
  }
  if (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  ) {
    return true;
  }
  return false;
}

function parseIpv4MappedIpv6(h: string): [number, number, number, number] | null {
  const dotted = h.match(/^(?:::ffff:|(?:0+:){5}ffff:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i);
  if (dotted) {
    return [Number(dotted[1]), Number(dotted[2]), Number(dotted[3]), Number(dotted[4])];
  }
  const hex = h.match(/^(?:::ffff:|(?:0+:){5}ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
  }
  return null;
}

export function isPrivateOrLocalHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  if (
    !h ||
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h === "::" ||
    h === "::1" ||
    /^(?:0+:){7}0+$/.test(h) ||
    /^(?:0+:){7}0*1$/.test(h)
  ) {
    return true;
  }
  if (h.startsWith("::ffff:") || /^(?:0+:){5}ffff:/i.test(h)) {
    const mapped = parseIpv4MappedIpv6(h);
    return mapped ? isPrivateIpv4Octets(...mapped) : true;
  }
  if (/^f[cd][0-9a-f]{2}:/i.test(h) || /^fe[89ab][0-9a-f]:/i.test(h) || /^ff[0-9a-f]{2}:/i.test(h)) {
    return true;
  }
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    return isPrivateIpv4Octets(
      Number(ipv4[1]),
      Number(ipv4[2]),
      Number(ipv4[3]),
      Number(ipv4[4])
    );
  }
  return false;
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
  if (isPrivateOrLocalHost(parsed.hostname)) {
    throw new Error("private or local network address not allowed");
  }
  return parsed;
}

export async function assertSafeExternalUrlWithDns(rawUrl: string): Promise<URL> {
  const parsed = assertSafeExternalUrl(rawUrl);
  const host = parsed.hostname.replace(/^\[|\]$/g, "").split("%")[0];
  if (net.isIP(host) !== 0) {
    return parsed;
  }
  let records: Array<{ address: string; family: number }>;
  try {
    records = await dns.lookup(host, { all: true });
  } catch {
    throw new Error("could not resolve hostname");
  }
  if (!records || records.length === 0) {
    throw new Error("could not resolve hostname");
  }
  for (const rec of records) {
    if (isPrivateOrLocalHost(rec.address)) {
      throw new Error("private or local network address not allowed");
    }
  }
  return parsed;
}
