import assert from "node:assert/strict";
import dns from "node:dns/promises";
import https from "node:https";
import { EventEmitter } from "node:events";
import { IncomingMessage, request } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import net, { Socket, type LookupFunction } from "node:net";
import { test } from "node:test";
import { assertVideoSourceUrl, fetchMediaUrl, getMediaProxyUrl } from "../src/mediaNetwork.js";
import { isPrivateOrLocalHost } from "../src/net.js";

test("media URL policy accepts approved HTTPS hosts and blocks special-use addresses", () => {
  assert.equal(assertVideoSourceUrl("https://www.youtube.com/watch?v=abcdefghijk").hostname, "www.youtube.com");
  for (const url of [
    "http://www.youtube.com/watch?v=abcdefghijk",
    "https://www.youtube.com:8443/watch?v=abcdefghijk",
    "https://www.youtube.com.example.test/video.mp4",
    "https://unapproved.example.test/video.mp4",
  ]) {
    assert.throws(() => assertVideoSourceUrl(url));
  }
  for (const address of [
    "127.0.0.1", "100.64.0.1", "169.254.0.1", "198.18.0.1", "239.0.0.1",
    "::", "::ffff:127.0.0.1", "2001:db8::1", "fc00::1", "fe80::1", "ff02::1",
  ]) {
    assert.equal(isPrivateOrLocalHost(address), true, address);
  }
  assert.equal(isPrivateOrLocalHost("8.8.8.8"), false);
  assert.equal(isPrivateOrLocalHost("2606:4700:4700::1111"), false);
});

test("Chinese video platforms and their official share links are accepted as sources", () => {
  for (const url of [
    "https://www.bilibili.com/video/BV13x41117TL",
    "https://b23.tv/example",
    "https://www.bilibili.tv/en/video/123",
    "https://www.douyin.com/video/6961737553342991651",
    "https://v.douyin.com/example/",
    "https://www.ixigua.com/6996881461559165471",
    "https://v.qq.com/x/page/q326831cny0.html",
    "https://w.mgtv.com/b/427837/15588271.html",
    "https://m.weibo.cn/status/4189191225395228",
    "https://www.acfun.cn/v/ac35457073",
  ]) {
    assert.equal(assertVideoSourceUrl(url).href, url);
  }
  for (const url of [
    "https://weixin.qq.com/video/123",
    "https://www.bilibili.com.example.test/video/BV13x41117TL",
    "https://fake-douyin.com/video/6961737553342991651",
    "http://b23.tv/example",
  ]) {
    assert.throws(() => assertVideoSourceUrl(url));
  }
});

test("media redirects independently validate DNS and reuse only the checked addresses", async (t) => {
  const queried: string[] = [];
  const connected: string[] = [];
  const first = "8.8.8.8";
  const redirected = "1.1.1.1";
  let redirectUrl = "https://new-cdn.example.test/video.m3u8";
  let blockRedirect = false;
  t.mock.method(dns, "lookup", async (hostname: string) => {
    queried.push(hostname);
    return hostname === "www.youtube.com."
      ? [{ address: first, family: 4 }]
      : [{ address: redirected, family: 4 }, ...(blockRedirect ? [{ address: "10.0.0.1", family: 4 }] : [])];
  });
  t.mock.method(https, "request", (url: URL, options: { lookup: Function }, onResponse: (response: IncomingMessage) => void) => {
    const request = new EventEmitter();
    return Object.assign(request, { end() {
      options.lookup(url.hostname, { all: true }, (error: Error | null, addresses: { address: string }[]) => {
        assert.equal(error, null);
        connected.push(...addresses.map(({ address }) => address));
      });
      const message = new IncomingMessage(new Socket());
      if (url.hostname === "www.youtube.com") {
        message.statusCode = 302;
        message.headers.location = redirectUrl;
      } else {
        message.statusCode = 200;
        message.headers["content-type"] = "video/mp4";
        message.push(null);
      }
      onResponse(message);
    } });
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const url = "https://www.youtube.com/video.mp4";
  assert.throws(() => assertVideoSourceUrl(redirectUrl), /video host is not supported/);
  const response = await fetchMediaUrl(url, { method: "HEAD" });
  assert.equal(response.status, 200);
  assert.deepEqual(queried, ["www.youtube.com.", "new-cdn.example.test."]);
  assert.deepEqual(connected, [first, redirected]);
  blockRedirect = true;
  await assert.rejects(fetchMediaUrl(url, { method: "HEAD" }), /private or local network address/);
  assert.deepEqual(connected, [first, redirected, first]);

  for (const invalid of ["http://new-cdn.example.test/video.m3u8", "https://new-cdn.example.test:8443/video.m3u8"]) {
    redirectUrl = invalid;
    const lookupCount = queried.length;
    await assert.rejects(fetchMediaUrl(url, { method: "HEAD" }), /Video URLs must use HTTPS on port 443/);
    assert.deepEqual(queried.slice(lookupCount), ["www.youtube.com."]);
  }
});

test("the downloader proxy permits public CDN destinations and denies private DNS results before connecting", async (t) => {
  const addresses = new Map([
    ["cdn.example.test.", [{ address: "1.1.1.1", family: 4 }]],
    ["mixed.example.test.", [{ address: "1.1.1.1", family: 4 }, { address: "10.0.0.1", family: 4 }]],
  ]);
  const connections: Array<[string, string]> = [];
  t.mock.method(dns, "lookup", async (hostname: string) => addresses.get(hostname) ?? []);
  t.mock.method(net, "connect", (options: { host: string; lookup: LookupFunction }) => {
    options.lookup(options.host, {}, (error, address) => {
      assert.equal(error, null);
      assert.equal(typeof address, "string");
      connections.push([options.host, address]);
    });
    const socket = new Socket();
    process.nextTick(() => socket.emit("connect"));
    return socket;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const proxy = await getMediaProxyUrl();
  function tunnelStatus(authority: string): Promise<number | undefined> {
    return new Promise((resolve, reject) => {
      const outbound = request(proxy, { method: "CONNECT", path: authority, signal: AbortSignal.timeout(3000) });
      outbound.on("connect", (response, socket) => {
        socket.destroy();
        resolve(response.statusCode);
      });
      outbound.on("error", reject);
      outbound.end();
    });
  }
  assert.equal(await tunnelStatus("cdn.example.test:443"), 200);
  assert.equal(await tunnelStatus("[2606:4700:4700::1111]:443"), 200);
  assert.equal(await tunnelStatus("mixed.example.test:443"), 403);
  assert.equal(await tunnelStatus("cdn.example.test:8443"), 403);
  assert.deepEqual(connections, [
    ["cdn.example.test", "1.1.1.1"],
    ["2606:4700:4700::1111", "2606:4700:4700::1111"],
  ]);
});
