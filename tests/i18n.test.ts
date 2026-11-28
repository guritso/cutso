import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const readPublic = (file: string) => readFileSync(new URL(`../public/${file}`, import.meta.url), "utf8");
const runtime = readPublic("i18n.js");
const context = {
  window: {} as {
    CutsoCatalogs: Record<string, Record<string, string | Record<string, string>>>;
    CutsoI18n: {
      setLang(lang: string): void;
      t(key: string, params: Record<string, unknown>): string;
      resolve(value: string): string;
      error(error: { code?: string; message: string }): string;
    };
  },
  document: {
    documentElement: { lang: "" },
    addEventListener() {},
    querySelectorAll: () => [],
    body: undefined as { nodeType: number } | undefined,
  },
  Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
  CustomEvent: class {},
};
Object.assign(context.window, { dispatchEvent() {} });
runInNewContext(readPublic("i18n-catalog.js"), context);
runInNewContext(runtime, context);
context.document.body = { nodeType: 0 };

const { CutsoCatalogs: catalogs, CutsoI18n: i18n } = context.window;
const keyPattern = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const languages = ["en", "pt", "es"];

function parameters(pattern: string) {
  return [...new Set(Array.from(pattern.matchAll(/\{([a-z][a-z0-9_]*)\}/g), match => match[1]))].sort();
}

test("UI catalogs have identical semantic keys and named parameters", () => {
  assert.deepEqual(Object.keys(catalogs).sort(), [...languages].sort());
  const keys = Object.keys(catalogs.en).sort();
  for (const lang of languages) {
    assert.deepEqual(Object.keys(catalogs[lang]).sort(), keys, lang);
    for (const key of keys) {
      assert.match(key, keyPattern);
      const source = catalogs.en[key];
      const message = catalogs[lang][key];
      if (typeof source === "string") {
        assert.equal(typeof message, "string", key);
        assert.ok((message as string).trim(), `${lang}.${key}`);
        assert.deepEqual(parameters(message as string), parameters(source), `${lang}.${key}`);
      } else {
        assert.equal(typeof message, "object", key);
        const forms = message as Record<string, string>;
        assert.equal(forms.$plural, source.$plural, key);
        assert.ok(forms.other, `${lang}.${key} needs an Intl.PluralRules fallback`);
        for (const [category, pattern] of Object.entries(forms)) {
          if (category !== "$plural") {
            assert.ok(pattern.trim(), `${lang}.${key}.${category}`);
            assert.deepEqual(parameters(pattern), parameters(source[category] ?? source.other), key);
          }
        }
      }
    }
  }
});

import { readdirSync } from "node:fs";

function readPublicModules(dir = new URL("../public/", import.meta.url)): string {
  const chunks: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const entryUrl = new URL(entry.name + (entry.isDirectory() ? "/" : ""), dir);
    if (entry.isDirectory()) {
      chunks.push(readPublicModules(entryUrl));
    } else if (entry.name.endsWith(".js") && entry.name !== "i18n-catalog.js") {
      chunks.push(readFileSync(entryUrl, "utf8"));
    }
  }
  return chunks.join("\n");
}

test("every referenced UI key exists in each catalog", () => {
  const frontendJs = readPublicModules();
  const html = readPublic("index.html");
  const references = [
    ...Array.from((frontendJs + runtime).matchAll(/\b(?:I18N\.(?:t|ui)|t|ui)\(\s*["']([^"']+)["']/g), match => match[1]),
    ...Array.from(html.matchAll(/\bdata-i18n-content="([^"]+)"/g), match => match[1]),
    ...Array.from(runtime.matchAll(/^    "(?:[^"\\]|\\.)+": "([^"]+)"[,]?$/gm), match => match[1]),
    ...Array.from(runtime.matchAll(/^    \[\/.+, "([^"]+)", match =>/gm), match => match[1]),
  ];
  assert.ok(references.length > 300);
  assert.doesNotMatch(frontendJs, /\bI18N\.tr\(/);
  for (const key of references) {
    assert.match(key, keyPattern);
    for (const lang of languages) assert.ok(Object.hasOwn(catalogs[lang], key), `${lang}.${key}`);
  }
});

test("configuration estimates format numbers and select plural forms in the active locale", () => {
  const expected = {
    en: ["up to 1 clip (≈ 1)", "up to 1,200 clips (≈ 2)"],
    pt: ["até 1 clipe (≈ 1)", "até 1.200 clipes (≈ 2)"],
    es: ["hasta 1 clip (≈ 1)", "hasta 1200 clips (≈ 2)"],
  };
  for (const lang of languages) {
    i18n.setLang(lang);
    assert.equal(i18n.t("configure_estimated_clips", { max: 1, estimate: 1 }), expected[lang][0]);
    assert.equal(i18n.t("configure_estimated_clips", { max: 1200, estimate: 2 }), expected[lang][1]);
  }
});

test("API codes take priority and legacy details still localize", () => {
  i18n.setLang("pt");
  const error = i18n.error({ code: "not_found", message: "Server fallback text" });
  assert.equal(i18n.resolve(error), "Rota não encontrada");
  i18n.setLang("es");
  assert.equal(i18n.resolve(error), "Ruta no encontrada");
  assert.equal(i18n.resolve(i18n.error({ message: "downloading video (42%)" })), "Descargando el video (42%)");
  assert.equal(i18n.resolve(i18n.error({ message: "Unrecognized detail" })), "Unrecognized detail");
});
