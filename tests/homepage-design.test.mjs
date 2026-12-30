import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const root = new URL("../", import.meta.url);
const html = readFileSync(new URL("index.html", root), "utf8");
const controller = html.match(/<script>\s*([\s\S]*?)<\/script>/)[1];

const handoff = readFileSync(new URL("public/landing/cosmos-handoff.js", root), "utf8");
const cosmos = readFileSync(new URL("public/landing/cosmos.js", root), "utf8");

function fixture({ mobile = false, windows = false, emailFailure = false, offer, search } = {}) {
  const nodes = [...html.matchAll(/<([a-z][\w-]*)\b([^>]*)>/gi)].map(([, tag, source]) => {
    const attributes = Object.fromEntries([...source.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(([, key, value]) => [key, value ?? ""]));
    return {
      tag, attributes, hidden: "hidden" in attributes, disabled: "disabled" in attributes,
      value: "", textContent: "", href: attributes.href, listeners: {},
      classList: { add() {}, remove() {}, toggle() {} },
      dataset: { platform: attributes["data-platform"], step: attributes["data-step"] },
      showModal() { this.open = true; }, pause() {}, replaceChildren() {}, removeAttribute() {},
      querySelector() { return { addEventListener() {} }; },
      getBoundingClientRect() { return { top: 0, width: 960, height: 820 }; },
      setAttribute(key, value) { this.attributes[key] = value; },
      getAttribute(key) { return this.attributes[key] ?? null; },
      addEventListener(event, listener) { this.listeners[event] = listener; },
      focus() { this.focused = true; }, blur() {}, select() {}, setSelectionRange() {},
      scrollIntoView() { this.scrolled = true; },
    };
  });
  const byId = (id) => nodes.find((node) => node.attributes.id === id) || null;
  const query = (selector) => nodes.filter((node) => selector.split(",").some((part) =>
    part.startsWith("[") && part.slice(1, -1) in node.attributes));
  const select = (selector) => {
    if (selector.startsWith("#")) return byId(selector.slice(1));
    const step = selector.match(/^\.setup-step\[data-step="(\d)"\]$/);
    if (step) return nodes.find(node => node.dataset.step === step[1]);
    return nodes.find(node => (node.attributes.class || "").split(" ").includes(selector.slice(1)));
  };
  const calls = [];
  const store = new Map();
  const media = { matches: mobile, addEventListener() {} };
  const window = {
    matchMedia: (query) => query.includes("max-width") ? media : { matches: false },
    localStorage: { getItem: (key) => store.get(key), setItem: (key, value) => store.set(key, value) },
    location: { pathname: "/", search: search ?? "?utm_source=example&utm_campaign=launch", assign() {} },
    crypto: { randomUUID: () => "test-attempt-key" },
    setTimeout(callback, delay) { if (delay <= 350) callback(); return 1; }, clearTimeout() {}, addEventListener() {},
  };
  class Observer { observe() {} }
  const context = {
    document: { getElementById: byId, querySelector: select, querySelectorAll: query, addEventListener() {}, createElement: () => ({}) },
    matchMedia: query => query.includes("max-width") ? media : { matches: false, addEventListener() {} },
    IntersectionObserver: Observer, ResizeObserver: Observer, requestAnimationFrame() {}, cancelAnimationFrame() {},
    window, navigator: { userAgent: windows ? "Windows NT 10.0" : "Macintosh" },
    URL, URLSearchParams, AbortController, console: { warn() {} }, setTimeout: window.setTimeout, clearTimeout() {},
    async fetch(url, options) {
      calls.push({ url, options });
      if (url === "/api/checkout/offer") return { ok: true, json: async () => offer ?? ({ formattedPrice: "$24.99", currency: "USD", billingCadence: "one_time" }) };
      if (url === "/api/send-download-links") {
        const payload = JSON.parse(options.body);
        if (payload.handoffOnly) return { ok: true, json: async () => ({ handoffUrl: "https://sidestream.tv/api/send-download-links?handoff=test" }) };
        return { ok: !emailFailure, status: emailFailure ? 503 : 200 };
      }
      return { ok: true };
    },
  };
  for (const source of [controller, cosmos, handoff]) vm.runInNewContext(source, context);
  return { byId, query, calls, ready: () => new Promise(setImmediate) };
}

test("real homepage markup wires email submission, validation, campaign and retry identity", async () => {
  const f = fixture({ mobile: true, emailFailure: true });
  await f.ready();
  assert.equal(f.byId("mobile-download-handoff-fields").hidden, false);
  const form = f.byId("mobile-download-handoff");
  const input = f.byId("mobile-download-email");
  const submit = () => form.listeners.submit({ preventDefault() {} });
  input.value = "invalid";
  await submit();
  assert.equal(f.byId("mobile-download-status").textContent, "Enter a valid email address.");
  assert.equal(f.calls.filter((call) => JSON.parse(call.options?.body || "{}").email).length, 0);
  input.value = "  Example@Example.com  ";
  await submit();
  await submit();
  const sent = f.calls.filter((call) => JSON.parse(call.options?.body || "{}").email);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].options.headers["Idempotency-Key"], sent[1].options.headers["Idempotency-Key"]);
  assert.deepEqual(JSON.parse(sent[0].options.body), { email: "example@example.com", page: "/", utmSource: "example", utmCampaign: "launch" });
  assert.equal(f.byId("mobile-download-submit").disabled, false);
  assert.equal(f.byId("mobile-download-status").textContent, "Could not send the email. Try again.");
});

test("successful email uses production feedback and mobile Free returns to the open form", async () => {
  const f = fixture({ mobile: true });
  await f.ready();
  f.byId("mobile-download-email").value = "example@example.com";
  await f.byId("mobile-download-handoff").listeners.submit({ preventDefault() {} });
  assert.equal(f.byId("mobile-download-status").textContent, "Sent. Check your inbox on your computer.");
  let prevented = false;
  f.query("[data-onboard]")[0].listeners.click({ type: "click", preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(f.byId("mobile-download-email").focused, true);
  assert.equal(f.byId("mobile-download-handoff").scrolled, true);
});

test("desktop setup selects the OS, preserves direct links and skips mobile handoffs", async () => {
  for (const windows of [false, true]) {
    const f = fixture({ windows });
    await f.ready();
    const entries = f.query("[data-onboard]");
    assert.equal(entries.length, 4);
    entries[0].listeners.click({ preventDefault() {} });
    assert.equal(f.byId("setup-dialog").open, true);
    assert.equal(f.byId("installer-download").href, `https://sidestream.tv/api/download${windows ? "?platform=win32-x64" : ""}`);
    assert.equal(f.query("[data-platform-download]")[0].href, "https://sidestream.tv/api/download");
    assert.equal(f.query("[data-windows-download]")[0].href, "https://sidestream.tv/api/download?platform=win32-x64");
    assert.equal(f.calls.some((call) => call.url === "/api/send-download-links"), false);
    assert.equal(f.calls.filter((call) => call.url === "/api/acquisition/observe").length, 1);
  }
});

test("regional offers update Unlimited only and referral observations remain bounded", async () => {
  const f = fixture({ search: "?utm_source=manychat-instagram", offer: {
    formattedPrice: "₩24,900", currency: "KRW", billingCadence: "one_time",
  } });
  await f.ready();
  assert.equal(f.query("[data-checkout-offer-price]")[0].textContent, "₩24,900");
  assert.equal(f.query("[data-price-currency]")[0].textContent, "Pro in USD · Unlimited in KRW");
  assert.equal(f.query("[data-checkout-offer-annual-term]")[0].hidden, true);
  assert.equal(f.calls.filter(c => c.url === "/api/referral-visit").length, 1);
  const invalid = fixture({ offer: { formattedPrice: "<b>bad</b>", currency: "invalid" } });
  await invalid.ready();
  assert.equal(invalid.query("[data-checkout-offer-price]")[0].textContent, "");
  assert.equal(invalid.calls.some(c => c.url === "/api/referral-visit"), false);
});

test("published page has real checkout/auth links and all local media", () => {
  assert.match(html, /href="\/api\/checkout\/start\?plan=pro_monthly"/);
  assert.match(html, /href="\/api\/checkout\/start\?plan=unlimited_one_time"/);
  assert.match(html, /id="google-login"[^>]+href="\/api\/auth\/google\/start\?next=\/account.html"/);
  assert.match(html, /<link rel="canonical" href="https:\/\/sidestream\.tv\/"/);
  assert.match(html, /@vercel\/analytics/);
  assert.match(html, /src="\/ugc-arrival\.js"/);
  assert.match(html, /src="\/landing\/cosmos\.js"/);
  assert.doesNotMatch(html, /youtube-search|id="trusted-by"|demo-caption/);
  assert.doesNotMatch(html, /noindex|Preview only|not connected|LOCAL MOCKUP/);
  for (const [, path] of html.matchAll(/(?:src|poster)="(\/landing\/[^"]+)"/g)) {
    assert.equal(existsSync(new URL(`public${path}`, root)), true, path);
  }
});
