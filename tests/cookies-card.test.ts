import assert from "node:assert/strict";
import test from "node:test";

test("settings opens a single Cookies manager with a separate form for adding named entries", async () => {
  Object.assign(globalThis, { window: { CutsoI18n: { ui: (key: string) => key } } });
  const { renderCookiesCardHtml } = await import("../public/components/cookies-card.js");
  const html = renderCookiesCardHtml({ scope: "user", idPrefix: "userCookie" });
  const outsideDialog = html.replace(/<dialog\b[^>]*>[\s\S]*?<\/dialog>/g, "");
  assert.match(outsideDialog, />Cookies<\/h2>/);
  assert.match(outsideDialog, /aria-haspopup="dialog"/);
  assert.doesNotMatch(outsideDialog, /textarea|<form/);
  assert.match(html, /data-cookie-form hidden/);
  assert.match(html, /name="name" required/);
  assert.match(html, /data-cookie-add/);
});
