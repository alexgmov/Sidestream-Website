import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const root = new URL("../", import.meta.url);
const html = readFileSync(new URL("index.html", root), "utf8");
const controller = html.match(/<script>\s*([\s\S]*?)<\/script>/)[1];

function fixture({ mobile = false, windows = false, emailFailure = false } = {}) {
  const nodes = [...html.matchAll(/<([a-z][\w-]*)\b([^>]*)>/gi)].map(([, tag, source]) => {
    const attributes = Object.fromEntries([...source.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(([, key, value]) => [key, value ?? ""]));
    return {
      tag, attributes, hidden: "hidden" in attributes, disabled: "disabled" in attributes,
      value: "", textContent: "", href: attributes.href, listeners: {},
      classList: { add() {}, remove() {} },
      setAttribute(key, value) { this.attributes[key] = value; },
      getAttribute(key) { return this.attributes[key] ?? null; },
      addEventListener(event, listener) { this.listeners[event] = listener; },
      focus() { this.focused = true; }, blur() {}, select() {}, setSelectionRange() {},
      scrollIntoView() { this.scrolled = true; },
    };
  });
  const byId = (id) => nodes.find((node) => node.attributes.id === id) || null;
  const query = (selector) => nodes.filter((node) => selector.split(",").some((part) => part.trim().slice(1, -1) in node.attributes));
  const calls = [];
  const store = new Map();
  const media = { matches: mobile, addEventListener() {} };
  const window = {
    matchMedia: (query) => query.includes("max-width") ? media : { matches: false },
    localStorage: { getItem: (key) => store.get(key), setItem: (key, value) => store.set(key, value) },
    location: { pathname: "/", search: "?utm_source=example&utm_campaign=launch", assign() {} },
    crypto: { randomUUID: () => "test-attempt-key" },
    setTimeout(callback, delay) { if (delay <= 350) callback(); return 1; }, clearTimeout() {}, addEventListener() {},
  };
  vm.runInNewContext(controller, {
    document: { getElementById: byId, querySelectorAll: query, body: { classList: { add() {}, remove() {} } } },
    window, navigator: { userAgent: windows ? "Windows NT 10.0" : "Macintosh" },
    URL, URLSearchParams, AbortController, console: { warn() {} }, setTimeout: () => 1, clearTimeout() {},
    async fetch(url, options) {
      calls.push({ url, options });
      if (url === "/api/checkout/offer") return { ok: true, json: async () => ({ formattedPrice: "$24.99", currency: "USD", billingCadence: "one_time" }) };
      if (url === "/api/send-download-links") {
        const payload = JSON.parse(options.body);
        if (payload.handoffOnly) return { ok: true, json: async () => ({ handoffUrl: "https://sidestream.tv/api/send-download-links?handoff=test" }) };
        return { ok: !emailFailure, status: emailFailure ? 503 : 200 };
      }
      return { ok: true };
    },
  });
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
  f.query("[data-platform-download]")[0].listeners.click({ type: "click", preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(f.byId("mobile-download-email").focused, true);
  assert.equal(f.byId("mobile-download-handoff").scrolled, true);
});

test("desktop downloads select the OS and use direct links without preparing mobile handoffs", async () => {
  for (const windows of [false, true]) {
    const f = fixture({ windows });
    await f.ready();
    for (const link of f.query("[data-platform-download]")) {
      assert.equal(link.href, `https://sidestream.tv/api/download${windows ? "?platform=win32-x64" : ""}`);
      link.listeners.click({ type: "click", preventDefault() { assert.fail("Desktop download was intercepted"); } });
    }
    assert.equal(f.calls.some((call) => call.url === "/api/send-download-links"), false);
    assert.equal(f.calls.filter((call) => call.url === "/api/acquisition/observe").length, 1);
  }
});

test("published page has real checkout/auth links and all local media", () => {
  assert.match(html, /href="\/api\/checkout\/start\?plan=pro_monthly"/);
  assert.match(html, /href="\/api\/checkout\/start\?plan=unlimited_one_time"/);
  assert.match(html, /id="google-login"[^>]+href="\/api\/auth\/google\/start\?next=\/account.html"/);
  assert.doesNotMatch(html, /noindex|Preview only|not connected|LOCAL MOCKUP/);
  for (const [, path] of html.matchAll(/(?:src|poster)="(\/landing\/[^"]+)"/g)) {
    assert.equal(existsSync(new URL(`public${path}`, root)), true, path);
  }
});
