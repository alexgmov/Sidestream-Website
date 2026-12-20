import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const html = readFileSync(new URL("../public/cosmos.html", import.meta.url), "utf8");
const controller = readFileSync(new URL("../public/landing/cosmos-handoff.js", import.meta.url), "utf8");
const cosmos = readFileSync(new URL("../public/landing/cosmos.js", import.meta.url), "utf8");

function fixture({ mobile = true, emailStatus = 200, storageBlocked = false, send } = {}) {
  const nodes = [...html.matchAll(/<([a-z][\w-]*)\b([^>]*)>/gi)].map(([, tag, source]) => {
    const attributes = Object.fromEntries([...source.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(([, key, value]) => [key, value ?? ""]));
    const classes = new Set();
    return {
      tag, attributes, hidden: "hidden" in attributes, disabled: "disabled" in attributes,
      value: "", textContent: "", listeners: {}, classes,
      classList: { add: (...names) => names.forEach(n => classes.add(n)), remove: (...names) => names.forEach(n => classes.delete(n)) },
      setAttribute(key, value) { this.attributes[key] = value; },
      addEventListener(event, listener) { this.listeners[event] = listener; },
      focus() { this.focused = true; }, blur() { this.blurred = true; },
      scrollIntoView() { this.scrolled = true; },
    };
  });
  const byId = id => nodes.find(node => node.attributes.id === id) || null;
  const requests = [];
  const timers = new Map();
  const stored = new Map();
  let serial = 0;
  const window = {
    matchMedia: () => ({ matches: mobile, addEventListener() {} }),
    location: { pathname: "/cosmos.html", search: "?utm_source=Instagram&utm_medium=social&utm_campaign=launch&utm_content=invalid%20value" },
    localStorage: {
      getItem(key) { if (storageBlocked) throw new Error("blocked"); return stored.get(key); },
      setItem(key, value) { if (storageBlocked) throw new Error("blocked"); stored.set(key, value); },
    },
    crypto: { randomUUID: () => `attempt-${++serial}` },
    setTimeout(fn) { timers.set(++serial, fn); return serial; },
    clearTimeout(id) { timers.delete(id); },
  };
  vm.runInNewContext(controller, {
    document: { getElementById: byId }, window, navigator: { userAgent: "iPhone" },
    URL, URLSearchParams, AbortController, console: { warn() {} },
    async fetch(url, options) {
      const body = JSON.parse(options.body);
      requests.push({ url, options, body });
      if (body.handoffOnly) return { ok: true, json: async () => ({ handoffUrl: "https://sidestream.tv/api/send-download-links?handoff=fixture" }) };
      return send ? send(options) : { ok: emailStatus === 200, status: emailStatus };
    },
  });
  return {
    byId, requests, timers, stored,
    ready: () => new Promise(setImmediate),
    submit: () => byId("mobile-download-handoff").listeners.submit({ preventDefault() {} }),
    emails: () => requests.filter(request => request.body.email),
  };
}

test("Cosmos submits normalized email and bounded campaign fields to the existing endpoint", async () => {
  const f = fixture();
  await f.ready();
  f.byId("mobile-download-email").value = "invalid";
  await f.submit();
  assert.equal(f.emails().length, 0);
  assert.equal(f.byId("mobile-download-status").textContent, "Enter a valid email address.");
  f.byId("mobile-download-email").value = "  Editor@Example.com  ";
  await f.submit();
  assert.deepEqual(f.emails()[0].body, {
    email: "editor@example.com", page: "/cosmos.html", utmSource: "instagram", utmMedium: "social", utmCampaign: "launch",
  });
  assert.equal(f.emails()[0].url, "/api/send-download-links");
  assert.equal(f.byId("mobile-download-status").textContent, "Sent. Check your inbox on your computer.");
  assert.equal(f.stored.get("sidestream.download.email"), "editor@example.com");
  await f.submit();
  assert.equal(f.emails().length, 1, "A successful submission must not send twice");
});

test("failed email retries retain identity and changing email starts a new attempt", async () => {
  const f = fixture({ emailStatus: 503 });
  await f.ready();
  f.byId("mobile-download-email").value = "editor@example.com";
  await f.submit();
  await f.submit();
  assert.equal(f.emails()[0].options.headers["Idempotency-Key"], f.emails()[1].options.headers["Idempotency-Key"]);
  assert.equal(f.byId("mobile-download-submit").disabled, false);
  assert.equal(f.byId("mobile-download-status").textContent, "Could not send the email. Try again.");
  f.byId("mobile-download-email").value = "other@example.com";
  await f.submit();
  assert.notEqual(f.emails()[0].options.headers["Idempotency-Key"], f.emails()[2].options.headers["Idempotency-Key"]);
});

test("rate limiting and blocked browser storage preserve accurate delivery feedback", async () => {
  for (const emailStatus of [200, 429]) {
    const f = fixture({ emailStatus, storageBlocked: true });
    await f.ready();
    f.byId("mobile-download-email").value = "editor@example.com";
    await f.submit();
    assert.equal(f.byId("mobile-download-status").textContent, emailStatus === 200
      ? "Sent. Check your inbox on your computer."
      : "Too many requests. Try again in a few minutes.");
  }
});

test("a stalled email times out, prevents overlapping sends, and stays retryable", async () => {
  const f = fixture({ send: options => new Promise((resolve, reject) => {
    options.signal.addEventListener("abort", () => reject(new Error("timed out")));
  }) });
  await f.ready();
  f.byId("mobile-download-email").value = "editor@example.com";
  const pending = f.submit();
  await f.submit();
  assert.equal(f.emails().length, 1);
  assert.equal(f.byId("mobile-download-submit").disabled, true);
  for (const timer of f.timers.values()) timer();
  await pending;
  assert.equal(f.byId("mobile-download-submit").disabled, false);
  assert.equal(f.byId("mobile-download-status").textContent, "Could not send the email. Try again.");
  assert.equal(f.timers.size, 0);
});

test("desktop does not prepare a handoff and mobile entry returns to the email form", async () => {
  const f = fixture({ mobile: false });
  await f.ready();
  assert.equal(f.requests.length, 0);
  const focus = cosmos.slice(cosmos.indexOf("  function focusMobileHandoff()"), cosmos.indexOf("  $$('[data-mobile-handoff]')"));
  for (const mobile of [false, true]) {
    const context = {
      $: selector => f.byId(selector.slice(1)),
      matchMedia: () => ({ matches: mobile }), reducedMotion: { matches: true },
      setTimeout: fn => fn(),
    };
    assert.equal(vm.runInNewContext(focus + "\nfocusMobileHandoff();", context), mobile);
  }
  assert.equal(f.byId("mobile-download-email").focused, true);
  assert.equal(f.byId("mobile-download-handoff").scrolled, true);
  assert.match(cosmos, /function openSetup\(video = null\) \{\s*if \(focusMobileHandoff\(\)\) return;/);
  assert.match(html, /data-platform-download data-mobile-handoff>Mac/);
  assert.match(html, /data-windows-download data-mobile-handoff>Windows/);
  assert.match(html, /<script defer src="\/landing\/cosmos-handoff.js"><\/script>/);
});
