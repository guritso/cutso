import assert from "node:assert/strict";
import dns from "node:dns/promises";
import https from "node:https";
import { EventEmitter } from "node:events";
import { IncomingMessage } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { Socket } from "node:net";
import { test } from "node:test";
import { assertVideoSourceUrl, fetchMediaUrl } from "../src/mediaNetwork.js";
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

test("media redirects independently validate DNS and reuse only the checked addresses", async (t) => {
  const queried: string[] = [];
  const connected: string[] = [];
  const first = "8.8.8.8";
  const redirected = "1.1.1.1";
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
        message.headers.location = "https://www.youtu.be/redirected";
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
  const response = await fetchMediaUrl(url, { method: "HEAD" });
  assert.equal(response.status, 200);
  assert.deepEqual(queried, ["www.youtube.com.", "www.youtu.be."]);
  assert.deepEqual(connected, [first, redirected]);
  blockRedirect = true;
  await assert.rejects(fetchMediaUrl(url, { method: "HEAD" }), /private or local network address/);
  assert.deepEqual(connected, [first, redirected, first]);
});
