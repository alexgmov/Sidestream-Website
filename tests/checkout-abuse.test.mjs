import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import {
  access,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Pool } from "pg";
import { SIDESTREAM_PRICING_CONTRACT } from "../config/pricing-contract.mjs";
const CURRENT_GLOBAL_AMOUNT = SIDESTREAM_PRICING_CONTRACT.global.amountMinor;
const CURRENT_MONTHLY_AMOUNT = SIDESTREAM_PRICING_CONTRACT.global.monthlyAmountMinor;
import {
  getActivationCheckoutIdempotencyKey,
  getCheckoutParametersFingerprint,
  getCheckoutSessionIdempotencyKey,
  sanitizeAccountNextPath,
} from "../api/_lib/entitlement.ts";
import {
  ACQUISITION_COOKIE_NAME,
  verifyBrowserAcquisitionCookie,
} from "../api/_lib/acquisition-cookie.ts";
import {
  createManyChatEmailDeliveryHandoff,
  createServerOwnedDeliveryHandoff,
} from "../api/_lib/acquisition-handoff.ts";
import { loadInjectedHandler } from "./helpers/handler-loader.mjs";
import { invokeHandler } from "./helpers/http.mjs";
import { createApiContractHarness } from "./helpers/api-contract-harness.mjs";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const migrationsDirectory = join(repositoryRoot, "db", "migrations");
const TEST_SECRET = "checkout-abuse-test-secret-with-at-least-32-bytes";
const BASE_URL = "https://sidestream.test";
const VALID_INTENT_ID = "11111111-1111-4111-8111-111111111111";
const CONTROLLED_ENVIRONMENT = [
  "SIDESTREAM_POSTGRES_URL",
  "SIDESTREAM_POSTGRES_PRISMA_URL",
  "SIDESTREAM_POSTGRES_URL_NON_POOLING",
  "SIDESTREAM_TEST_POSTGRES_URL",
  "POSTGRES_URL",
  "POSTGRES_PRISMA_URL",
  "POSTGRES_URL_NON_POOLING",
  "SIDESTREAM_LICENSE_HASH_SECRET",
  "SIDESTREAM_ANONYMOUS_ACQUISITION_SECRET",
  "SIDESTREAM_RATE_LIMIT_HASH_SECRET",
  "SIDESTREAM_PRO_PRODUCT_ID",
  "SIDESTREAM_PRO_PRICE_ID",
  "SIDESTREAM_PRO_INDIA_PRICE_ID",
  "SIDESTREAM_PRO_BRAZIL_PRICE_ID",
  "SIDESTREAM_PRO_SOUTH_KOREA_PRICE_ID",
  "SIDESTREAM_PRO_MONTHLY_PRICE_ID",
  "SIDESTREAM_PRO_INDIA_MONTHLY_PRICE_ID",
  "SIDESTREAM_PRO_BRAZIL_MONTHLY_PRICE_ID",
  "SIDESTREAM_PRO_SOUTH_KOREA_MONTHLY_PRICE_ID",
  "SIDESTREAM_PRO_ANNUAL_PRICE_ID",
  "SIDESTREAM_UPGRADE_PRICING_V2_ENABLED",
  "SIDESTREAM_UPGRADE_PRICING_V2_ROLLOUT_BPS",
  "SIDESTREAM_UPGRADE_PRICING_V2_SECRET",
  "SIDESTREAM_BASE_URL",
  "PUBLIC_BASE_URL",
  "STRIPE_SECRET_KEY",
  "VERCEL_ENV",
  "VERCEL_URL",
  "POSTGRES_SSL",
  "POSTGRES_POOL_MAX",
];

test("Upgrade authenticates and then redirects the signed-in buyer to Stripe", async () => {
  let session = null;
  let intentCalls = 0;
  let checkoutCalls = 0;
  let limiterCalls = 0;
  let allowed = true;
  let selectedCountry = "";
  let selectedPlan;
  let acquisitionFailure = false;
  let acceptedHandoffToken = "";
  const authenticationCalls = [];
  const start = await loadInjectedHandler(
    new URL("../api/checkout/start.ts", import.meta.url),
    {
      "../_lib/account.js": {
        cleanString,
        async createCheckoutIntent(options) {
          intentCalls += 1;
          selectedCountry = options.buyerCountry;
          selectedPlan = options.selectedPlan;
          return {
            intentId: VALID_INTENT_ID,
            browserToken: "browser-capability",
            intentExpiresAt: "2026-07-15T12:00:00.000Z",
            kind: options.activationKey ? "activation" : "account",
            activationKey: options.activationKey || "",
          };
        },
        async createOrReuseCheckoutSession() {
          checkoutCalls += 1;
          return {
            ok: true,
            url: "https://checkout.stripe.test/session",
            reused: false,
          };
        },
        getBaseUrl: () => BASE_URL,
        getClientIp: () => "127.0.0.1",
        getSession: async () => session,
        getTrustedCheckoutCountry(headers) {
          const country = headers["x-vercel-ip-country"];
          return typeof country === "string" && /^[A-Za-z]{2}$/.test(country)
            ? country.toUpperCase()
            : "ZZ";
        },
        methodNotAllowed,
        async recordAuthenticatedAccountAcquisition(options) {
          authenticationCalls.push(options);
        },
        redirect,
        async resolveRequiredCheckoutAcquisition() {
          if (acquisitionFailure) throw new Error("Checkout acquisition integrity is not intact.");
          return {
            acquisitionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            browserCookieValue: "signed-browser-cookie",
            acceptedHandoffToken,
            origin: "browser_cookie",
          };
        },
        sendJson,
      },
      "../_lib/entitlement.js": {
        isLegacyVercelHost: (host) => String(host || "").split(":", 1)[0] ===
          "sidestream-xi.vercel.app",
      },
      "../_lib/rate-limit.js": {
        applyRateLimitHeaders,
        async consumeRateLimit() {
          limiterCalls += 1;
          return rateLimitResult(allowed);
        },
        sendRateLimitExceeded,
      },
    },
  );

  const signedOut = await invokeHandler(start, {
    method: "GET",
    url: "/api/checkout/start?activation=activation-bound",
    headers: { host: "sidestream.test", "x-forwarded-proto": "https" },
  });
  assert.equal(signedOut.response.statusCode, 302);
  const authUrl = new URL(signedOut.response.getHeader("location"));
  assert.equal(authUrl.pathname, "/api/auth/google/start");
  assert.equal(
    authUrl.searchParams.get("next"),
    "/api/checkout/start?activation=activation-bound",
  );
  assert.equal(intentCalls, 0);
  assert.equal(checkoutCalls, 0);
  assert.equal(authenticationCalls.length, 0);

  acceptedHandoffToken = "verified-delivery-handoff";
  const handoffEntry = await invokeHandler(start, {
    url: "/api/checkout/start?handoff=untrusted-query-handoff",
    headers: { host: "sidestream.test" },
  });
  assert.equal(new URL(handoffEntry.response.getHeader("location")).searchParams.get("next"),
    "/api/checkout/start?handoff=verified-delivery-handoff");
  acceptedHandoffToken = "";

  acquisitionFailure = true;
  for (const plan of ["pro_monthly", "unlimited_one_time"]) {
    const recoveryEntry = await invokeHandler(start, {
      url: `/api/checkout/start?activation=owner-recovery&plan=${plan}&handoff=untrusted-query-handoff`,
      headers: { host: "sidestream.test" },
    });
    assert.equal(recoveryEntry.response.statusCode, 302);
    const destination = new URL(recoveryEntry.response.getHeader("location"));
    assert.equal(destination.pathname, "/api/auth/google/start");
    assert.equal(destination.searchParams.get("next"),
      `/api/checkout/start?activation=owner-recovery&plan=${plan}`);
  }
  session = accountSession({ active: false });
  const blockedPurchase = await invokeHandler(start, {
    url: "/api/checkout/start", headers: { host: "sidestream.test" },
  });
  assert.equal(blockedPurchase.response.statusCode, 503);
  assert.equal(blockedPurchase.response.json.code, "acquisition_unavailable");
  assert.equal(intentCalls, 0);
  assert.equal(checkoutCalls, 0);
  assert.equal(authenticationCalls.length, 0);
  acquisitionFailure = false;
  session = null;

  const legacyBare = await invokeHandler(start, {
    method: "GET",
    url: "/api/checkout/start",
    headers: { host: "sidestream-xi.vercel.app", "x-forwarded-proto": "https" },
  });
  assert.equal(legacyBare.response.statusCode, 302);
  assert.equal(
    legacyBare.response.getHeader("location"),
    `${BASE_URL}/api/checkout/start`,
  );
  const legacyActivation = await invokeHandler(start, {
    method: "GET",
    url: "/api/checkout/start?activation=activation-legacy-1.0.13",
    headers: { host: "sidestream-xi.vercel.app", "x-forwarded-proto": "https" },
  });
  assert.equal(legacyActivation.response.statusCode, 302);
  assert.equal(
    legacyActivation.response.getHeader("location"),
    `${BASE_URL}/api/checkout/start?activation=activation-legacy-1.0.13`,
  );

  session = accountSession({ active: false });
  const accepted = await invokeHandler(start, {
    method: "GET",
    url: "/api/checkout/start?activation=activation-bound",
    headers: { host: "sidestream.test", "x-forwarded-proto": "https" },
  });
  assert.equal(accepted.response.statusCode, 303);
  assert.equal(
    accepted.response.getHeader("location"),
    "https://checkout.stripe.test/session",
  );
  assert.equal(intentCalls, 1);
  assert.equal(checkoutCalls, 1);
  assert.equal(limiterCalls, 1);
  assert.equal(selectedCountry, "ZZ");
  assert.deepEqual(authenticationCalls[0], {
    acquisitionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    accountId: session.accountId,
  });

  const trustedIndia = await invokeHandler(start, {
    method: "GET",
    url: "/api/checkout/start?country=US&currency=USD&amount=1&offer=forged",
    headers: {
      host: "sidestream.test",
      "x-forwarded-proto": "https",
      "x-vercel-ip-country": "in",
    },
  });
  assert.equal(trustedIndia.response.statusCode, 303);
  assert.equal(selectedCountry, "IN");
  assert.equal(intentCalls, 2);
  assert.equal(checkoutCalls, 2);

  allowed = false;
  const throttled = await invokeHandler(start, {
    method: "GET",
    url: "/api/checkout/start",
    headers: { host: "sidestream.test", "x-forwarded-proto": "https" },
  });
  assert.equal(throttled.response.statusCode, 429);
  assert.equal(throttled.response.getHeader("retry-after"), "47");
  assert.equal(checkoutCalls, 2);

  allowed = true;
  session = accountSession({ active: true });
  const owner = await invokeHandler(start, {
    method: "GET",
    url: "/api/checkout/start",
    headers: { host: "sidestream.test", "x-forwarded-proto": "https" },
  });
  assert.equal(owner.response.statusCode, 302);
  assert.match(owner.response.getHeader("location"), /checkout=already_owned/);
  assert.equal(intentCalls, 2);
  assert.equal(checkoutCalls, 2);

  for (const plan of ["pro_monthly", "unlimited_one_time"]) {
    session = null;
    const signedOutPlan = await invokeHandler(start, {
      method: "GET", url: `/api/checkout/start?activation=chosen&plan=${plan}`,
      headers: { host: "sidestream.test" },
    });
    const next = new URL(signedOutPlan.response.getHeader("location")).searchParams.get("next");
    assert.equal(next, `/api/checkout/start?activation=chosen&plan=${plan}`);
    assert.equal(sanitizeAccountNextPath(next), next);
    const canonical = await invokeHandler(start, {
      method: "GET", url: next, headers: { host: "sidestream-xi.vercel.app" },
    });
    assert.equal(canonical.response.getHeader("location"), `${BASE_URL}${next}`);
    session = accountSession({ active: false });
    const chosen = await invokeHandler(start, {
      method: "GET", url: sanitizeAccountNextPath(next), headers: { host: "sidestream.test" },
    });
    assert.equal(chosen.response.statusCode, 303);
    assert.equal(selectedPlan, plan);
  }
  const beforeInvalid = intentCalls;
  for (const query of ["plan=", "plan=free", "plan=PRO_MONTHLY", "plan=pro_monthly&plan=unlimited_one_time"]) {
    const invalid = await invokeHandler(start, {
      method: "GET", url: `/api/checkout/start?${query}`, headers: { host: "sidestream.test" },
    });
    assert.equal(invalid.response.statusCode, 400);
    assert.equal(invalid.response.json.code, "invalid_plan");
    assert.equal(sanitizeAccountNextPath(`/api/checkout/start?${query}`), "/account.html");
  }
  assert.equal(intentCalls, beforeInvalid);

  const [index, account, startSource] = await Promise.all([
    readFile(join(repositoryRoot, "index.html"), "utf8"),
    readFile(join(repositoryRoot, "account.html"), "utf8"),
    readFile(join(repositoryRoot, "api", "checkout", "start.ts"), "utf8"),
  ]);
  assert.match(index, /href="\/api\/checkout\/start\?plan=pro_monthly"/);
  assert.match(index, /href="\/api\/checkout\/start\?plan=unlimited_one_time"/);
  assert.match(account, /href="\/upgrade.html(?:\?from=account)?"/);
  assert.doesNotMatch(startSource, /text\/html|<form|<button/);
  assert.doesNotMatch(stripComments(startSource), /\bgetStripe\s*\(/);
});

test("database-backed intents serialize retries, rotate deliberately, and fulfill once", {
  timeout: 120_000,
}, async () => {
  const environmentSnapshot = snapshotEnvironment(CONTROLLED_ENVIRONMENT);
  const postgres = await startEphemeralPostgres();
  const databasePool = new Pool({
    connectionString: postgres.connectionString,
    max: 12,
    ssl: false,
  });
  let runtimeModules;

  try {
    await applyMigrations(databasePool);
    configureRuntime(postgres.connectionString);
    runtimeModules = await loadRuntimeModules();
    const { account, acquisition: acquisitionBrowser } = runtimeModules;
    await assertPaidActivationIdentitySnapshot(account, databasePool);
    const stripe = new RecordingStripe();
    account.__setCheckoutAbuseStripeClient(stripe);

    const buyer = await seedFreeAccount(databasePool, "concurrent-buyer");
    await assertDamagedAcquisitionRecovery(account, databasePool, buyer);
    const buyerSession = accountSession({
      accountId: buyer.accountId,
      email: buyer.email,
      active: false,
    });
    const acquisition = await createRuntimeAcquisition(account);
    const directCookie = verifyBrowserAcquisitionCookie(
      acquisition.browserCookieValue,
      { secret: TEST_SECRET, now: new Date("2026-08-03T12:00:00.000Z") },
    );
    await Promise.all(Array.from({ length: 24 }, (_, index) => index % 2 === 0
      ? acquisitionBrowser.ensureBrowserAcquisition(directCookie)
      : account.recordAuthenticatedAccountAcquisition({
          acquisitionId: acquisition.acquisitionId,
          accountId: buyer.accountId,
          occurredAt: new Date("2026-08-03T12:00:30.000Z"),
        })));
    const deliveryToken = createManyChatEmailDeliveryHandoff({
      intendedIdentity: buyer.email,
    }, {
      secret: TEST_SECRET,
      now: new Date("2026-08-03T12:00:00.000Z"),
    });
    const deliveryResponse = createHeaderResponse();
    const deliveryAcquisition = await account.resolveRequiredCheckoutAcquisition(
      { headers: {} },
      deliveryResponse,
      {
        handoffToken: deliveryToken,
        now: new Date("2026-08-03T12:01:00.000Z"),
      },
    );
    assert.equal(deliveryAcquisition.origin, "server_delivery_handoff");
    const delayedDeliveryCookie = verifyBrowserAcquisitionCookie(
      deliveryAcquisition.browserCookieValue,
      { secret: TEST_SECRET, now: new Date("2026-08-03T12:01:00.000Z") },
    );
    await acquisitionBrowser.ensureBrowserAcquisition(delayedDeliveryCookie);
    const delayedDeliveryRoot = await databasePool.query(
      `select first_observed_at, entry_channel, integrity_state
       from public.sidestream_acquisitions where id = $1`,
      [deliveryAcquisition.acquisitionId],
    );
    assert.deepEqual(delayedDeliveryRoot.rows[0], {
      first_observed_at: new Date("2026-08-03T12:00:00.000Z"),
      entry_channel: "manychat_email",
      integrity_state: "intact",
    });
    const delayedDeliveryConflicts = await databasePool.query(
      `select count(*)::integer as count
       from public.sidestream_acquisition_conflicts
       where acquisition_id = $1 and conflict_type = 'root_first_touch'`,
      [deliveryAcquisition.acquisitionId],
    );
    assert.equal(delayedDeliveryConflicts.rows[0].count, 0);
    const facebookToken = createServerOwnedDeliveryHandoff({
      entryChannel: "facebook_lead_form",
      intendedIdentity: buyer.email,
    }, {
      secret: TEST_SECRET,
      now: new Date("2026-08-03T12:05:00.000Z"),
    });
    const facebookAcquisition = await account.resolveRequiredCheckoutAcquisition(
      { headers: {} },
      createHeaderResponse(),
      {
        handoffToken: facebookToken,
        now: new Date("2026-08-03T12:08:00.000Z"),
      },
    );
    const facebookCookie = verifyBrowserAcquisitionCookie(
      facebookAcquisition.browserCookieValue,
      { secret: TEST_SECRET, now: new Date("2026-08-03T12:08:00.000Z") },
    );
    await acquisitionBrowser.ensureBrowserAcquisition(facebookCookie);
    const facebookRoot = await databasePool.query(
      `select first_observed_at, entry_channel, integrity_state
       from public.sidestream_acquisitions where id = $1`,
      [facebookAcquisition.acquisitionId],
    );
    assert.deepEqual(facebookRoot.rows[0], {
      first_observed_at: new Date("2026-08-03T12:05:00.000Z"),
      entry_channel: "facebook_lead_form",
      integrity_state: "intact",
    });
    const forwarded = await account.completeGoogleAuthenticationAcquisition({
      oauthAcquisitionCookieValue: deliveryAcquisition.browserCookieValue,
      nextPath: `/api/checkout/start?handoff=${encodeURIComponent(deliveryToken)}`,
      exactVerifiedEmail: "forwarded-buyer@example.com",
      accountId: buyer.accountId,
      response: createHeaderResponse(),
      now: new Date("2026-08-03T12:02:00.000Z"),
    });
    assert.equal(forwarded.possibleForwardedHandoff, true);
    const authenticationReplay = await account.completeGoogleAuthenticationAcquisition({
      oauthAcquisitionCookieValue: deliveryAcquisition.browserCookieValue,
      nextPath: `/api/checkout/start?handoff=${encodeURIComponent(deliveryToken)}`,
      exactVerifiedEmail: buyer.email,
      accountId: buyer.accountId,
      response: createHeaderResponse(),
      now: new Date("2026-08-03T12:03:00.000Z"),
    });
    assert.equal(authenticationReplay.possibleForwardedHandoff, false);
    const forgedChannelAcquisition = await account.resolveRequiredCheckoutAcquisition(
      { headers: {} },
      createHeaderResponse(),
      {
        handoffToken: "manychat_email",
        now: new Date("2026-08-03T12:04:00.000Z"),
      },
    );
    assert.equal(forgedChannelAcquisition.origin, "website_direct_or_unknown");
    const forgedChannelRoot = await databasePool.query(
      `select first_observed_source, entry_channel, attribution_confidence
       from public.sidestream_acquisitions where id = $1`,
      [forgedChannelAcquisition.acquisitionId],
    );
    assert.deepEqual(forgedChannelRoot.rows[0], {
      first_observed_source: "website_direct_or_unknown",
      entry_channel: "website",
      attribution_confidence: "exact_sidestream_entry",
    });
    const authenticationStages = await databasePool.query(
      `select count(*)::integer as count
       from public.sidestream_acquisition_stages
       where acquisition_id = $1 and stage = 'authentication_completed'`,
      [deliveryAcquisition.acquisitionId],
    );
    assert.equal(authenticationStages.rows[0].count, 1);
    await assert.rejects(
      account.createCheckoutIntent({ session: buyerSession }),
      /canonical acquisition is required/i,
    );
    const intent = await account.createCheckoutIntent({
      acquisitionId: acquisition.acquisitionId,
      session: buyerSession,
    });
    assert.ok(intent);
    const initialUpgradeSnapshot = await databasePool.query(
      `
        select upgrade_pricing_experiment_id, upgrade_pricing_decision_reason,
          upgrade_pricing_variant, upgrade_pricing_billing_model,
          upgrade_pricing_acquisition_id, upgrade_pricing_checkout_intent_id
        from public.sidestream_checkout_intents where id = $1
      `,
      [intent.intentId],
    );
    assert.deepEqual(initialUpgradeSnapshot.rows[0], {
      upgrade_pricing_experiment_id: "upgrade-pricing-v2",
      upgrade_pricing_decision_reason: "kill_switch",
      upgrade_pricing_variant: "control_one_time",
      upgrade_pricing_billing_model: "one_time",
      upgrade_pricing_acquisition_id: acquisition.acquisitionId,
      upgrade_pricing_checkout_intent_id: intent.intentId,
    });
    await databasePool.query(
      "update public.sidestream_checkout_intents set acquisition_id = null where id = $1",
      [intent.intentId],
    );
    assert.deepEqual(
      await account.createOrReuseCheckoutSession({
        intentId: intent.intentId,
        browserToken: intent.browserToken,
        session: buyerSession,
        baseUrl: BASE_URL,
      }),
      {
        ok: false,
        statusCode: 503,
        error: "Checkout acquisition linkage is unavailable",
        code: "acquisition_linkage_missing",
      },
    );
    await databasePool.query(
      "update public.sidestream_checkout_intents set acquisition_id = $2 where id = $1",
      [intent.intentId, acquisition.acquisitionId],
    );

    const raceBuyer = await seedFreeAccount(databasePool, "paid-eligibility-race");
    const raceSession = accountSession({
      accountId: raceBuyer.accountId,
      email: raceBuyer.email,
      active: false,
    });
    const raceAcquisition = await createRuntimeAcquisition(account);
    const raceIntent = await account.createCheckoutIntent({
      acquisitionId: raceAcquisition.acquisitionId,
      session: raceSession,
    });
    assert.ok(raceIntent);
    const eligibilityWriter = await databasePool.connect();
    try {
      await eligibilityWriter.query("begin");
      await eligibilityWriter.query(
        "select pg_advisory_xact_lock(hashtext($1))",
        [`sidestream:paid-eligibility:${raceBuyer.accountId}`],
      );
      await eligibilityWriter.query(
        `
          insert into public.sidestream_licenses (
            account_id, stripe_customer_id, stripe_subscription_id,
            plan_key, status, features, entitlement_status, status_reason
          ) values ($1, $2, null, 'sidestream_pro', 'active',
            '{"unlimited_downloads": true}'::jsonb, 'active', 'race_fixture')
        `,
        [raceBuyer.accountId, "cus_paid_eligibility_race"],
      );
      const writesBeforeRace = stripe.sessionCreateWrites.length;
      const checkoutBlockedOnGrant = account.createOrReuseCheckoutSession({
        intentId: raceIntent.intentId,
        browserToken: raceIntent.browserToken,
        session: raceSession,
        baseUrl: BASE_URL,
      });
      assert.equal(
        await Promise.race([
          checkoutBlockedOnGrant.then(() => "settled"),
          new Promise((resolve) => setTimeout(() => resolve("blocked"), 50)),
        ]),
        "blocked",
      );
      await eligibilityWriter.query("commit");
      assert.deepEqual(await checkoutBlockedOnGrant, {
        ok: false,
        statusCode: 409,
        error: "Sidestream Unlimited is already active. Open your account or use Restore Purchase.",
        code: "active_license",
      });
      assert.equal(stripe.sessionCreateWrites.length, writesBeforeRace);
    } finally {
      await eligibilityWriter.query("rollback").catch(() => {});
      eligibilityWriter.release();
    }

    const [first, second] = await Promise.all([
      account.createOrReuseCheckoutSession({
        intentId: intent.intentId,
        browserToken: intent.browserToken,
        session: buyerSession,
        baseUrl: BASE_URL,
      }),
      account.createOrReuseCheckoutSession({
        intentId: intent.intentId,
        browserToken: intent.browserToken,
        session: buyerSession,
        baseUrl: BASE_URL,
      }),
    ]);
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(first.url, second.url);
    assert.equal(stripe.countWrites("customers.create"), 1);
    assert.equal(stripe.countWrites("checkout.sessions.create"), 1);
    const initialIntent = await databasePool.query(
      "select acquisition_id from public.sidestream_checkout_intents where id = $1",
      [intent.intentId],
    );
    assert.equal(initialIntent.rows[0].acquisition_id, acquisition.acquisitionId);
    const initialWrite = stripe.sessionCreateWrites[0];
    assert.equal(
      initialWrite.params.metadata.sidestream_acquisition_id,
      acquisition.acquisitionId,
    );
    assert.equal(
      initialWrite.params.invoice_creation.invoice_data.metadata.sidestream_acquisition_id,
      acquisition.acquisitionId,
    );
    assert.equal(
      initialWrite.params.payment_intent_data.metadata.sidestream_acquisition_id,
      acquisition.acquisitionId,
    );

    process.env.SIDESTREAM_PRO_PRICE_ID = "price_checkout_changed_after_open";
    const stillOpen = await account.createOrReuseCheckoutSession({
      intentId: intent.intentId,
      browserToken: intent.browserToken,
      session: buyerSession,
      baseUrl: BASE_URL,
    });
    assert.equal(stillOpen.ok, true);
    assert.equal(stillOpen.url, first.url);
    assert.equal(stripe.countWrites("checkout.sessions.create"), 1);

    await databasePool.query(
      `
        update public.sidestream_checkout_intents
        set stripe_price_id = 'price_previous_catalog'
        where id = $1
      `,
      [intent.intentId],
    );
    const repriced = await account.createOrReuseCheckoutSession({
      intentId: intent.intentId,
      browserToken: intent.browserToken,
      session: buyerSession,
      baseUrl: BASE_URL,
    });
    assert.equal(repriced.ok, true);
    assert.notEqual(repriced.url, first.url);
    assert.equal(stripe.countWrites("checkout.sessions.expire"), 1);
    assert.equal(stripe.countWrites("checkout.sessions.create"), 2);

    const persistedCustomer = await databasePool.query(
      "select stripe_customer_id from public.sidestream_accounts where id = $1",
      [buyer.accountId],
    );
    buyerSession.stripeCustomerId = persistedCustomer.rows[0].stripe_customer_id;
    const rotated = await account.createOrReuseCheckoutSession({
      intentId: intent.intentId,
      browserToken: intent.browserToken,
      session: buyerSession,
      baseUrl: BASE_URL,
      rotateCancelledSession: true,
    });
    assert.equal(rotated.ok, true);
    assert.notEqual(rotated.url, repriced.url);
    assert.equal(stripe.countWrites("checkout.sessions.expire"), 2);
    assert.equal(stripe.countWrites("checkout.sessions.create"), 3);
    assert.notEqual(
      stripe.sessionCreateWrites[1].options.idempotencyKey,
      stripe.sessionCreateWrites[2].options.idempotencyKey,
    );

    stripe.expireExternally(stripe.sessionCreateWrites[2].session.id);
    await databasePool.query(
      `
        update public.sidestream_checkout_intents
        set stripe_price_id = 'price_previous_catalog'
        where id = $1
      `,
      [intent.intentId],
    );
    const replacedExpired = await account.createOrReuseCheckoutSession({
      intentId: intent.intentId,
      browserToken: intent.browserToken,
      session: buyerSession,
      baseUrl: BASE_URL,
    });
    assert.equal(replacedExpired.ok, true);
    assert.notEqual(replacedExpired.url, rotated.url);
    assert.equal(stripe.countWrites("checkout.sessions.expire"), 2);

    const activationKey = "activation-checkout-intent-exact";
    await seedActivation(databasePool, activationKey);
    const activationIntent = await account.createCheckoutIntent({
      acquisitionId: acquisition.acquisitionId,
      activationKey,
      session: buyerSession,
    });
    assert.ok(activationIntent);
    const activationCheckout = await account.createOrReuseCheckoutSession({
      intentId: activationIntent.intentId,
      browserToken: activationIntent.browserToken,
      session: buyerSession,
      baseUrl: BASE_URL,
    });
    assert.equal(activationCheckout.ok, true);
    let activationWrite = stripe.sessionCreateWrites.at(-1);
    assert.equal(
      activationWrite.options.idempotencyKey,
      getCheckoutSessionIdempotencyKey({
        kind: "activation",
        intentId: activationIntent.intentId,
        activationKey,
        attempt: 0,
        parametersFingerprint: getCheckoutParametersFingerprint(
          activationWrite.params,
        ),
      }),
    );
    assert.notEqual(
      activationWrite.options.idempotencyKey,
      getActivationCheckoutIdempotencyKey(activationKey),
    );
    assert.equal(
      activationWrite.params.metadata.sidestream_activation_key,
      activationKey,
    );
    assert.equal(activationWrite.session.allow_promotion_codes, true);
    const legacyActivationSessionId = activationWrite.session.id;
    stripe.setAllowPromotionCodes(legacyActivationSessionId, false);
    const replacementIntent = await account.createCheckoutIntent({
      acquisitionId: acquisition.acquisitionId,
      activationKey,
      session: buyerSession,
    });
    assert.ok(replacementIntent);
    const promotionReadyActivation = await account.createOrReuseCheckoutSession({
      intentId: replacementIntent.intentId,
      browserToken: replacementIntent.browserToken,
      session: buyerSession,
      baseUrl: BASE_URL,
    });
    assert.equal(promotionReadyActivation.ok, true);
    assert.notEqual(promotionReadyActivation.url, activationCheckout.url);
    assert.equal(stripe.countWrites("checkout.sessions.expire"), 3);
    assert.equal(stripe.sessionCreateWrites.at(-1).session.allow_promotion_codes, true);
    await databasePool.query(
      `
        update public.sidestream_checkout_intents
        set stripe_price_id = 'price_previous_catalog'
        where id = $1
      `,
      [activationIntent.intentId],
    );
    const repricedActivation = await account.createOrReuseCheckoutSession({
      intentId: activationIntent.intentId,
      browserToken: activationIntent.browserToken,
      session: buyerSession,
      baseUrl: BASE_URL,
    });
    assert.equal(repricedActivation.ok, true);
    assert.notEqual(repricedActivation.url, activationCheckout.url);
    assert.equal(stripe.countWrites("checkout.sessions.expire"), 3);
    activationWrite = stripe.sessionCreateWrites.at(-1);
    const attached = await databasePool.query(
      `
        select stripe_checkout_session_id
        from public.sidestream_activation_sessions
        where activation_key = $1
      `,
      [activationKey],
    );
    assert.equal(attached.rows[0].stripe_checkout_session_id, activationWrite.session.id);

    stripe.complete(activationWrite.session.id, {
      email: buyerSession.email,
      name: "Activation Buyer",
    });
    stripe.setAcquisitionId(
      activationWrite.session.id,
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    );
    assert.deepEqual(
      await account.fulfillCheckoutSession(activationWrite.session.id, activationKey),
      { fulfilled: false, reason: "acquisition_mismatch" },
    );
    stripe.setAcquisitionId(activationWrite.session.id, acquisition.acquisitionId);
    const deliveries = await Promise.all([
      account.fulfillCheckoutSession(activationWrite.session.id, activationKey),
      account.upsertLicenseFromCheckoutSession({ id: activationWrite.session.id }),
    ]);
    assert.ok(
      deliveries.every((delivery) => delivery.fulfilled),
      JSON.stringify(deliveries),
    );
    const licenseCount = await databasePool.query(
      `
        select count(*)::integer as count
        from public.sidestream_licenses
        where stripe_checkout_session_id = $1
      `,
      [activationWrite.session.id],
    );
    assert.equal(licenseCount.rows[0].count, 1);
    const fulfilledActivation = await databasePool.query(
      `
        select account_id, stripe_checkout_session_id
        from public.sidestream_activation_sessions
        where activation_key = $1
      `,
      [activationKey],
    );
    assert.ok(fulfilledActivation.rows[0].account_id);
    assert.equal(
      fulfilledActivation.rows[0].stripe_checkout_session_id,
      activationWrite.session.id,
    );
    const fulfilledIntent = await databasePool.query(
      `
        select acquisition_id, state, stripe_customer_id
        from public.sidestream_checkout_intents
        where id = $1
      `,
      [activationIntent.intentId],
    );
    assert.deepEqual(fulfilledIntent.rows[0], {
      acquisition_id: acquisition.acquisitionId,
      state: "completed",
      stripe_customer_id: activationWrite.session.customer,
    });

    const indiaBuyer = await seedFreeAccount(databasePool, "india-buyer");
    const indiaBuyerSession = accountSession({
      accountId: indiaBuyer.accountId,
      email: indiaBuyer.email,
      active: false,
    });
    process.env.SIDESTREAM_PRO_INDIA_PRICE_ID =
      "price_checkout_india_wrong_amount";
    await assert.rejects(
      account.createCheckoutIntent({
        acquisitionId: acquisition.acquisitionId,
        buyerCountry: "IN",
        session: indiaBuyerSession,
      }),
      /does not match approved Checkout offer sidestream-unlimited-india/,
    );

    process.env.SIDESTREAM_PRO_INDIA_PRICE_ID = "price_checkout_india";
    const indiaIntent = await account.createCheckoutIntent({
      acquisitionId: acquisition.acquisitionId,
      buyerCountry: "IN",
      session: indiaBuyerSession,
    });
    assert.ok(indiaIntent);
    const indiaCheckout = await account.createOrReuseCheckoutSession({
      intentId: indiaIntent.intentId,
      browserToken: indiaIntent.browserToken,
      session: indiaBuyerSession,
      baseUrl: BASE_URL,
    });
    assert.equal(indiaCheckout.ok, true);
    const indiaWrite = stripe.sessionCreateWrites.at(-1);
    assert.equal(indiaWrite.params.line_items[0].price, "price_checkout_india");
    assert.equal(
      indiaWrite.params.metadata.sidestream_offer_id,
      "sidestream-unlimited-india",
    );
    assert.equal(indiaWrite.params.metadata.sidestream_offer_country, "IN");
    assert.equal(indiaWrite.params.metadata.sidestream_offer_currency, "inr");
    assert.equal(indiaWrite.params.metadata.sidestream_offer_amount_minor, "49900");
    const indiaSnapshot = await databasePool.query(
      `
        select offer_id, offer_country, offer_currency, offer_amount_minor,
          offer_stripe_product_id, offer_stripe_price_id
        from public.sidestream_checkout_intents
        where id = $1
      `,
      [indiaIntent.intentId],
    );
    assert.deepEqual(indiaSnapshot.rows[0], {
      offer_id: "sidestream-unlimited-india",
      offer_country: "IN",
      offer_currency: "inr",
      offer_amount_minor: 49900,
      offer_stripe_product_id: "prod_checkout_test",
      offer_stripe_price_id: "price_checkout_india",
    });
    stripe.complete(indiaWrite.session.id, {
      email: indiaBuyer.email,
      name: "India Buyer",
    });
    assert.deepEqual(
      await account.fulfillCheckoutSession(indiaWrite.session.id),
      { fulfilled: true, activationBound: false, paidAcquisition: false },
    );

    const brazilBuyer = await seedFreeAccount(databasePool, "brazil-buyer");
    const brazilBuyerSession = accountSession({
      accountId: brazilBuyer.accountId,
      email: brazilBuyer.email,
      active: false,
    });
    process.env.SIDESTREAM_PRO_BRAZIL_PRICE_ID = "price_checkout_brazil";
    const brazilIntent = await account.createCheckoutIntent({
      acquisitionId: acquisition.acquisitionId,
      buyerCountry: "BR",
      session: brazilBuyerSession,
    });
    assert.ok(brazilIntent);
    const brazilCheckout = await account.createOrReuseCheckoutSession({
      intentId: brazilIntent.intentId,
      browserToken: brazilIntent.browserToken,
      session: brazilBuyerSession,
      baseUrl: BASE_URL,
    });
    assert.equal(brazilCheckout.ok, true);
    const brazilWrite = stripe.sessionCreateWrites.at(-1);
    assert.equal(brazilWrite.params.line_items[0].price, "price_checkout_brazil");
    assert.equal(brazilWrite.params.metadata.sidestream_offer_id, "sidestream-unlimited-brazil");
    assert.equal(brazilWrite.params.metadata.sidestream_offer_country, "BR");
    assert.equal(brazilWrite.params.metadata.sidestream_offer_currency, "brl");
    assert.equal(brazilWrite.params.metadata.sidestream_offer_amount_minor, "2500");
    stripe.complete(brazilWrite.session.id, {
      email: brazilBuyer.email,
      name: "Brazil Buyer",
    });
    assert.deepEqual(
      await account.fulfillCheckoutSession(brazilWrite.session.id),
      { fulfilled: true, activationBound: false, paidAcquisition: false },
    );

    const southKoreaBuyer = await seedFreeAccount(databasePool, "south-korea-buyer");
    const southKoreaBuyerSession = accountSession({
      accountId: southKoreaBuyer.accountId,
      email: southKoreaBuyer.email,
      active: false,
    });
    process.env.SIDESTREAM_PRO_SOUTH_KOREA_PRICE_ID =
      "price_checkout_south_korea";
    const southKoreaIntent = await account.createCheckoutIntent({
      acquisitionId: acquisition.acquisitionId,
      buyerCountry: "KR",
      session: southKoreaBuyerSession,
    });
    assert.ok(southKoreaIntent);
    const southKoreaCheckout = await account.createOrReuseCheckoutSession({
      intentId: southKoreaIntent.intentId,
      browserToken: southKoreaIntent.browserToken,
      session: southKoreaBuyerSession,
      baseUrl: BASE_URL,
    });
    assert.equal(southKoreaCheckout.ok, true);
    const southKoreaWrite = stripe.sessionCreateWrites.at(-1);
    assert.equal(
      southKoreaWrite.params.line_items[0].price,
      "price_checkout_south_korea",
    );
    assert.equal(
      southKoreaWrite.params.metadata.sidestream_offer_id,
      "sidestream-unlimited-south-korea",
    );
    assert.equal(southKoreaWrite.params.metadata.sidestream_offer_country, "KR");
    assert.equal(southKoreaWrite.params.metadata.sidestream_offer_currency, "krw");
    assert.equal(southKoreaWrite.params.metadata.sidestream_offer_amount_minor, "24900");
    stripe.complete(southKoreaWrite.session.id, {
      email: southKoreaBuyer.email,
      name: "South Korea Buyer",
    });
    stripe.completeZeroTotal(southKoreaWrite.session.id, "no_payment_required");
    assert.deepEqual(
      await account.fulfillCheckoutSession(southKoreaWrite.session.id),
      { fulfilled: true, activationBound: false, paidAcquisition: false },
    );

    // New purchases after the experiment use today's offer even for old cohorts.
    for (const [version, variant] of [[1, "monthly_half"], [2, "annual_same_price"]]) {
      const returning = await seedFreeAccount(databasePool, `returning-${variant}`);
      const returningSession = accountSession({ accountId: returning.accountId, email: returning.email });
      await databasePool.query(`insert into public.sidestream_upgrade_pricing_assignments
        (assignment_version, experiment_id, account_id, variant, billing_model, assignment_bucket, rollout_basis_points)
        values ($1, $2, $3, $4, 'subscription', 17, 5000)`,
        [version, `upgrade-pricing-v${version}`, returning.accountId, variant]);
      const history = async () => (await databasePool.query(
        'select * from public.sidestream_upgrade_pricing_assignments where account_id = $1',
        [returning.accountId])).rows;
      const before = await history();
      const currentIntent = await account.createCheckoutIntent({
        acquisitionId: acquisition.acquisitionId, buyerCountry: "US", session: returningSession,
      });
      const currentCheckout = await account.createOrReuseCheckoutSession({
        intentId: currentIntent.intentId, browserToken: currentIntent.browserToken,
        session: returningSession, baseUrl: BASE_URL,
      });
      assert.equal(currentCheckout.ok, true);
      const write = stripe.sessionCreateWrites.at(-1);
      assert.equal(write.params.mode, "payment");
      assert.equal(write.params.metadata.sidestream_offer_amount_minor, String(CURRENT_GLOBAL_AMOUNT));
      assert.match(write.params.custom_text.submit.message, /One-time payment/);
      assert.equal(write.params.allow_promotion_codes, true);
      assert.equal(write.params.subscription_data, undefined);
      assert.deepEqual(await history(), before);
      const exposures = await databasePool.query(`select count(*)::integer as count
        from public.sidestream_upgrade_pricing_exposures where account_id = $1`, [returning.accountId]);
      assert.equal(exposures.rows[0].count, 0);
    }

    // Exercise historical recurring terms explicitly; environment flags cannot
    // re-enable an ended experiment in the real new-purchase policy.
    runtimeModules.pricingFixture.setHistoricalExperiment(true);
    process.env.SIDESTREAM_UPGRADE_PRICING_V2_ENABLED = "true";
    process.env.SIDESTREAM_UPGRADE_PRICING_V2_ROLLOUT_BPS = "10000";
    process.env.SIDESTREAM_UPGRADE_PRICING_V2_SECRET = TEST_SECRET;
    process.env.SIDESTREAM_PRO_ANNUAL_PRICE_ID = "price_checkout_annual_v1";
    const annualBuyer = await seedFreeAccount(databasePool, "annual-buyer");
    const annualBuyerSession = accountSession({
      accountId: annualBuyer.accountId,
      email: annualBuyer.email,
      active: false,
    });
    const historicalActivationKey = "historical-annual-checkout";
    await seedActivation(databasePool, historicalActivationKey);
    const annualIntent = await account.createCheckoutIntent({
      activationKey: historicalActivationKey,
      acquisitionId: acquisition.acquisitionId,
      buyerCountry: "US",
      session: annualBuyerSession,
    });
    assert.ok(annualIntent);
    const annualSnapshot = await databasePool.query(
      `
        select upgrade_pricing_decision_reason, upgrade_pricing_assignment_id,
          upgrade_pricing_variant, upgrade_pricing_billing_model,
          upgrade_pricing_country, upgrade_pricing_currency,
          upgrade_pricing_amount_minor, upgrade_pricing_stripe_product_id,
          upgrade_pricing_stripe_price_id, upgrade_pricing_account_id,
          upgrade_pricing_acquisition_id, upgrade_pricing_checkout_intent_id
        from public.sidestream_checkout_intents where id = $1
      `,
      [annualIntent.intentId],
    );
    assert.deepEqual(annualSnapshot.rows[0], {
      upgrade_pricing_decision_reason: "rollout_annual",
      upgrade_pricing_assignment_id: assertUuid(annualSnapshot.rows[0].upgrade_pricing_assignment_id),
      upgrade_pricing_variant: "annual_same_price",
      upgrade_pricing_billing_model: "subscription",
      upgrade_pricing_country: "US",
      upgrade_pricing_currency: "usd",
      upgrade_pricing_amount_minor: "1999",
      upgrade_pricing_stripe_product_id: "prod_checkout_test",
      upgrade_pricing_stripe_price_id: "price_checkout_annual_v1",
      upgrade_pricing_account_id: annualBuyer.accountId,
      upgrade_pricing_acquisition_id: acquisition.acquisitionId,
      upgrade_pricing_checkout_intent_id: annualIntent.intentId,
    });
    const annualCheckout = await account.createOrReuseCheckoutSession({
      intentId: annualIntent.intentId,
      browserToken: annualIntent.browserToken,
      session: annualBuyerSession,
      baseUrl: BASE_URL,
    });
    assert.equal(annualCheckout.ok, true);
    const annualWrite = stripe.sessionCreateWrites.at(-1);
    assert.equal(annualWrite.params.mode, "subscription");
    assert.deepEqual(annualWrite.params.line_items, [
      { price: "price_checkout_annual_v1", quantity: 1 },
    ]);
    assert.equal(annualWrite.params.customer.startsWith("cus_"), true);
    assert.equal(annualWrite.params.allow_promotion_codes, true);
    for (const forbidden of [
      "customer_creation",
      "invoice_creation",
      "payment_intent_data",
    ]) {
      assert.equal(forbidden in annualWrite.params, false, forbidden);
    }
    assert.deepEqual(
      annualWrite.params.subscription_data.metadata,
      annualWrite.params.metadata,
    );
    assert.equal(
      annualWrite.params.metadata.sidestream_upgrade_variant,
      "annual_same_price",
    );
    assert.equal(
      annualWrite.params.metadata.sidestream_upgrade_billing_model,
      "subscription",
    );
    assert.match(
      annualWrite.params.custom_text.submit.message,
      /email you 30 days before renewal, before you're billed again/i,
    );

    process.env.SIDESTREAM_PRO_ANNUAL_PRICE_ID = "price_checkout_annual_v2";
    runtimeModules.pricingFixture.setHistoricalExperiment(false);
    const currentActivationIntent = await account.createCheckoutIntent({
      acquisitionId: acquisition.acquisitionId, activationKey: historicalActivationKey,
      buyerCountry: "US", session: annualBuyerSession,
    });
    const originalOffer = async () => (await databasePool.query(`select offer_amount_minor,
      offer_stripe_price_id, upgrade_pricing_billing_model, stripe_checkout_session_id
      from public.sidestream_checkout_intents where id = $1`, [currentActivationIntent.intentId])).rows[0];
    const currentOfferBeforeReuse = await originalOffer();
    const resumedHistorical = await account.createOrReuseCheckoutSession({
      intentId: currentActivationIntent.intentId, browserToken: currentActivationIntent.browserToken,
      session: annualBuyerSession, baseUrl: BASE_URL,
    });
    assert.equal(resumedHistorical.url, annualCheckout.url);
    assert.equal(currentOfferBeforeReuse.upgrade_pricing_billing_model, "one_time");
    assert.equal(currentOfferBeforeReuse.stripe_checkout_session_id, null);
    assert.deepEqual(await originalOffer(), currentOfferBeforeReuse,
      "resuming historical Checkout must not overwrite or bind today's one-time snapshot");
    const preservedAnnual = await account.createOrReuseCheckoutSession({
      intentId: annualIntent.intentId,
      browserToken: annualIntent.browserToken,
      session: annualBuyerSession,
      baseUrl: BASE_URL,
    });
    assert.equal(preservedAnnual.url, annualCheckout.url);
    assert.equal(stripe.sessionCreateWrites.at(-1).params.line_items[0].price,
      "price_checkout_annual_v1");
    const annualExposure = await databasePool.query(
      `select count(*)::integer as count
       from public.sidestream_upgrade_pricing_exposures
       where checkout_intent_id = $1`,
      [annualIntent.intentId],
    );
    assert.equal(annualExposure.rows[0].count, 1);

    runtimeModules.pricingFixture.setHistoricalExperiment(true);
    const travelingAnnualIntent = await account.createCheckoutIntent({
      acquisitionId: acquisition.acquisitionId,
      buyerCountry: "IN",
      session: annualBuyerSession,
    });
    assert.ok(travelingAnnualIntent);
    const travelingAnnualSnapshot = await databasePool.query(
      `select upgrade_pricing_decision_reason, upgrade_pricing_variant,
        upgrade_pricing_country, upgrade_pricing_currency,
        upgrade_pricing_amount_minor, upgrade_pricing_stripe_price_id
       from public.sidestream_checkout_intents where id = $1`,
      [travelingAnnualIntent.intentId],
    );
    assert.deepEqual(travelingAnnualSnapshot.rows[0], {
      upgrade_pricing_decision_reason: "existing_assignment",
      upgrade_pricing_variant: "annual_same_price",
      upgrade_pricing_country: "IN",
      upgrade_pricing_currency: "usd",
      upgrade_pricing_amount_minor: "1999",
      upgrade_pricing_stripe_price_id: "price_checkout_annual_v2",
    });

    const nextAnnualBuyer = await seedFreeAccount(databasePool, "next-annual-buyer");
    const nextAnnualSession = accountSession({
      accountId: nextAnnualBuyer.accountId,
      email: nextAnnualBuyer.email,
      active: false,
    });
    const nextAnnualIntent = await account.createCheckoutIntent({
      acquisitionId: acquisition.acquisitionId,
      buyerCountry: "US",
      session: nextAnnualSession,
    });
    assert.ok(nextAnnualIntent);
    const nextAnnualCheckout = await account.createOrReuseCheckoutSession({
      intentId: nextAnnualIntent.intentId,
      browserToken: nextAnnualIntent.browserToken,
      session: nextAnnualSession,
      baseUrl: BASE_URL,
    });
    assert.equal(nextAnnualCheckout.ok, true);
    assert.equal(stripe.sessionCreateWrites.at(-1).params.line_items[0].price,
      "price_checkout_annual_v2");

    process.env.SIDESTREAM_PRO_ANNUAL_PRICE_ID =
      "price_checkout_annual_wrong_amount";
    const fallbackBuyer = await seedFreeAccount(databasePool, "annual-fallback-buyer");
    const fallbackSession = accountSession({
      accountId: fallbackBuyer.accountId,
      email: fallbackBuyer.email,
      active: false,
    });
    const fallbackIntent = await account.createCheckoutIntent({
      acquisitionId: acquisition.acquisitionId,
      buyerCountry: "US",
      session: fallbackSession,
    });
    assert.ok(fallbackIntent);
    const fallbackSnapshot = await databasePool.query(
      `
        select upgrade_pricing_decision_reason, upgrade_pricing_assignment_id,
          upgrade_pricing_assignment_bucket, upgrade_pricing_variant,
          upgrade_pricing_billing_model, upgrade_pricing_amount_minor,
          upgrade_pricing_stripe_price_id
        from public.sidestream_checkout_intents where id = $1
      `,
      [fallbackIntent.intentId],
    );
    assert.deepEqual(fallbackSnapshot.rows[0], {
      upgrade_pricing_decision_reason: "assignment_unavailable",
      upgrade_pricing_assignment_id: null,
      upgrade_pricing_assignment_bucket: null,
      upgrade_pricing_variant: "control_one_time",
      upgrade_pricing_billing_model: "one_time",
      upgrade_pricing_amount_minor: String(CURRENT_GLOBAL_AMOUNT),
      upgrade_pricing_stripe_price_id: "price_checkout_changed_after_open",
    });
    const persistedFallbackAssignment = await databasePool.query(
      `select variant, billing_model from public.sidestream_upgrade_pricing_assignments
       where account_id = $1`,
      [fallbackBuyer.accountId],
    );
    assert.deepEqual(persistedFallbackAssignment.rows, []);
    const fallbackCheckout = await account.createOrReuseCheckoutSession({
      intentId: fallbackIntent.intentId,
      browserToken: fallbackIntent.browserToken,
      session: fallbackSession,
      baseUrl: BASE_URL,
    });
    assert.equal(fallbackCheckout.ok, true);
    assert.equal(stripe.sessionCreateWrites.at(-1).params.mode, "payment");

    runtimeModules.pricingFixture.setHistoricalExperiment(false);
    const stages = await databasePool.query(
      `
        select stage, count(*)::integer as count
        from public.sidestream_acquisition_stages
        where acquisition_id = $1
          and stage in ('checkout_started', 'checkout_completed', 'payment_settled')
        group by stage
        order by stage
      `,
      [acquisition.acquisitionId],
    );
    assert.deepEqual(stages.rows, [
      { stage: "checkout_completed", count: 4 },
      { stage: "checkout_started", count: 11 },
      { stage: "payment_settled", count: 4 },
    ]);
    await assertSelectedPlanCheckout(account, databasePool, stripe);

  } finally {
    if (runtimeModules) {
      const postgresModule = await import(
        pathToFileURL(join(repositoryRoot, "api", "_lib", "postgres.ts")).href
      );
      await postgresModule.getPostgresPool().end();
      await rm(runtimeModules.temporaryModuleDirectory, { recursive: true, force: true });
    }
    await databasePool.end().catch(() => {});
    restoreEnvironment(environmentSnapshot);
    await postgres.stop();
  }
});

async function assertDamagedAcquisitionRecovery(account, databasePool, buyer) {
  const created = await account.resolveRequiredCheckoutAcquisition(
    { headers: {} }, createHeaderResponse(),
  );
  const signedCookie = `${ACQUISITION_COOKIE_NAME}=${created.browserCookieValue}`;
  await databasePool.query(
    "update public.sidestream_acquisitions set integrity_state = 'quarantined' where id = $1",
    [created.acquisitionId],
  );
  const before = await databasePool.query(
    "select * from public.sidestream_acquisitions where id = $1", [created.acquisitionId],
  );
  const headers = { host: "sidestream.test", "x-forwarded-proto": "https", cookie: signedCookie };
  const start = await loadInjectedHandler(new URL("../api/auth/google/start.ts", import.meta.url), {
    "../../_lib/account.js": {
      ...account,
      getGoogleAuthUrl: (_request, { state }) => `https://accounts.google.test/auth?state=${state}`,
    },
  });
  const started = await invokeHandler(start, {
    url: "/api/auth/google/start?next=%2Faccount.html", headers,
  });
  assert.equal(started.response.statusCode, 302);
  const oauthCookies = started.response.getHeader("set-cookie");
  assert.ok(oauthCookies.some((value) => value.startsWith("sidestream_oauth_state=")));
  assert.ok(oauthCookies.some((value) => value.startsWith("sidestream_oauth_acquisition=;")));
  assert.ok(oauthCookies.every((value) => !value.startsWith(`${ACQUISITION_COOKIE_NAME}=`)),
    "do not clear or replace the damaged attribution cookie");

  let sessionsCreated = 0;
  let providerFailure = false;
  const callback = await loadInjectedHandler(new URL("../api/auth/google/callback.ts", import.meta.url), {
    "../../_lib/account.js": {
      ...account,
      exchangeGoogleCode: async () => {
        if (providerFailure) throw new Error("provider verification rejected");
        return { email: buyer.email };
      },
      upsertGoogleAccount: async () => buyer.accountId,
      createWebSession: async (...args) => {
        sessionsCreated += 1;
        return account.createWebSession(...args);
      },
    },
  });
  const state = new URL(started.response.getHeader("location")).searchParams.get("state");
  const cookieHeader = oauthCookies.map((value) => value.split(";", 1)[0]).join("; ");
  const completed = await invokeHandler(callback, {
    url: `/api/auth/google/callback?state=${state}&code=verified-fixture`,
    headers: { ...headers, cookie: `${signedCookie}; ${cookieHeader}` },
  });
  assert.equal(completed.response.statusCode, 303);
  assert.equal(completed.response.getHeader("location"), "/account.html");
  const sessionCookie = completed.response.getHeader("set-cookie")
    .find((value) => value.startsWith("sidestream_session=")).split(";", 1)[0];
  const authenticated = await account.getSession({ headers: { ...headers, cookie: sessionCookie } });
  assert.equal(authenticated.accountId, buyer.accountId);

  // Covers an in-flight OAuth round trip whose root was damaged after start,
  // as well as a callback carrying an invalid attribution signature.
  for (const attribution of [created.browserCookieValue, "forged-attribution"]) {
    const completed = await invokeHandler(callback, {
      url: "/api/auth/google/callback?state=fixture-state&code=verified-fixture",
      headers: { ...headers, cookie: `sidestream_oauth_state=fixture-state; sidestream_oauth_acquisition=${attribution}` },
    });
    assert.equal(completed.response.statusCode, 303);
  }
  assert.equal(sessionsCreated, 3);

  providerFailure = false;
  const ordinary = await invokeHandler(start, {
    url: "/api/auth/google/start?next=%2Faccount.html",
    headers: { host: "sidestream.test", "x-forwarded-proto": "https" },
  });
  const ordinaryState = new URL(ordinary.response.getHeader("location")).searchParams.get("state");
  const ordinaryCookie = ordinary.response.getHeader("set-cookie").map(value => value.split(";", 1)[0]).join("; ");
  const ordinaryCompleted = await invokeHandler(callback, {
    url: `/api/auth/google/callback?state=${ordinaryState}&code=verified-fixture`,
    headers: { ...headers, cookie: ordinaryCookie },
  });
  assert.equal(ordinaryCompleted.response.statusCode, 303);
  assert.equal(sessionsCreated, 4);
  const rejectedState = await invokeHandler(callback, {
    url: "/api/auth/google/callback?state=wrong&code=unused", headers,
  });
  assert.equal(rejectedState.response.statusCode, 400);
  providerFailure = true;
  const rejectedGoogle = await invokeHandler(callback, {
    url: "/api/auth/google/callback?state=fixture-state&code=invalid",
    headers: { ...headers, cookie: "sidestream_oauth_state=fixture-state" },
  });
  assert.equal(rejectedGoogle.response.statusCode, 502);
  assert.equal(sessionsCreated, 4);

  let session = null;
  const checkout = await loadInjectedHandler(new URL("../api/checkout/start.ts", import.meta.url), {
    "../_lib/account.js": {
      ...account,
      getSession: async () => session,
      createCheckoutIntent: async () => assert.fail("damaged attribution must never create Checkout"),
      createOrReuseCheckoutSession: async () => assert.fail("no Stripe call is allowed"),
    },
    "../_lib/rate-limit.js": {
      applyRateLimitHeaders,
      consumeRateLimit: async () => assert.fail("no purchase may start"),
      sendRateLimitExceeded,
    },
  });
  for (const active of [null, false, true]) {
    session = active === null ? null : accountSession({ accountId: buyer.accountId, active });
    for (const activation of ["", "?activation=existing-owner-restore"]) {
      const result = await invokeHandler(checkout, { url: `/api/checkout/start${activation}`, headers });
      assert.equal(result.response.statusCode, active === false ? 503 : 302);
      if (active) {
        const destination = new URL(result.response.getHeader("location"));
        assert.equal(destination.pathname, activation ? "/api/activation/claim" : "/account.html");
        if (activation) assert.equal(destination.searchParams.get("activation"), "existing-owner-restore");
      } else if (active === null) {
        const destination = new URL(result.response.getHeader("location"));
        assert.equal(destination.pathname, "/api/auth/google/start");
        assert.equal(destination.searchParams.get("next"), `/api/checkout/start${activation}`);
        assert.equal(result.response.getHeader("set-cookie"), undefined,
          "sign-in fallback must not replace damaged acquisition evidence");

        const recoveryStart = await invokeHandler(start, {
          url: `${destination.pathname}${destination.search}`, headers,
        });
        assert.equal(recoveryStart.response.statusCode, 302);
        const recoveryState = new URL(recoveryStart.response.getHeader("location"))
          .searchParams.get("state");
        const recoveryCookies = recoveryStart.response.getHeader("set-cookie")
          .map(value => value.split(";", 1)[0]).join("; ");
        providerFailure = false;
        const recoveryCallback = await invokeHandler(callback, {
          url: `/api/auth/google/callback?state=${recoveryState}&code=verified-fixture`,
          headers: { ...headers, cookie: `${signedCookie}; ${recoveryCookies}` },
        });
        assert.equal(recoveryCallback.response.statusCode, 303);
        assert.equal(recoveryCallback.response.getHeader("location"), `/api/checkout/start${activation}`);
        const recoverySessionCookie = recoveryCallback.response.getHeader("set-cookie")
          .find(value => value.startsWith("sidestream_session=")).split(";", 1)[0];
        const recoveredSession = await account.getSession({
          headers: { ...headers, cookie: recoverySessionCookie },
        });
        assert.equal(recoveredSession.accountId, buyer.accountId);

        session = accountSession({ accountId: recoveredSession.accountId, active: true });
        const recoveredOwner = await invokeHandler(checkout, {
          url: recoveryCallback.response.getHeader("location"), headers,
        });
        assert.equal(recoveredOwner.response.statusCode, 302);
        assert.equal(new URL(recoveredOwner.response.getHeader("location")).pathname,
          activation ? "/api/activation/claim" : "/account.html");
        session = null;
      } else assert.equal(result.response.json.code, "acquisition_unavailable");
    }
  }
  await assert.rejects(account.createCheckoutIntent({
    acquisitionId: created.acquisitionId,
    session: accountSession({ accountId: buyer.accountId, active: false }),
  }), { code: "acquisition_integrity_invalid" });
  const after = await databasePool.query(
    "select * from public.sidestream_acquisitions where id = $1", [created.acquisitionId],
  );
  assert.deepEqual(after.rows, before.rows, "authentication must not repair or rewrite attribution");
  const stages = await databasePool.query(
    "select count(*)::integer as count from public.sidestream_acquisition_stages where acquisition_id = $1 and stage = 'authentication_completed'",
    [created.acquisitionId],
  );
  assert.equal(stages.rows[0].count, 0);

  const harness = createApiContractHarness();
  const activation = harness.store.seedActivation({ activationKey: "damaged-cookie-restore", deviceId: "owner-device" });
  const claim = await loadInjectedHandler(new URL("../api/activation/claim.ts", import.meta.url), {
    "../_lib/account.js": harness.dependencies,
    "../_lib/paid-acquisition.js": {
      PAID_ACQUISITION_SOURCE: "paid-acquisition-mc-v1",
      associatePaidAcquisitionActivationWithOutcome: async () => ({ outcome: "installation_claimed_recorded" }),
    },
  });
  const owner = harness.activeSession("existing-owner");
  const confirmation = await invokeHandler(claim, {
    url: "/api/activation/claim?activation=damaged-cookie-restore", headers, session: owner,
  });
  assert.equal(confirmation.response.statusCode, 200);
  assert.equal(activation.accountId, null, "GET must not bind or transfer a device");
  const csrf = confirmation.response.body.match(/name="csrf" value="([^"]+)"/)[1];
  const form = { method: "POST", url: "/api/activation/claim", session: owner,
    headers: { ...headers, origin: BASE_URL, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ activation: "damaged-cookie-restore", csrf, intent: "restore" }).toString() };
  const wrongOwner = await invokeHandler(claim, { ...form, session: harness.activeSession("other-owner") });
  assert.equal(wrongOwner.response.statusCode, 403);
  const restored = await invokeHandler(claim, form);
  assert.equal(restored.response.statusCode, 303);
  assert.equal(activation.accountId, owner.accountId);
}

async function assertSelectedPlanCheckout(account, pool, stripe) {
  process.env.SIDESTREAM_PRO_MONTHLY_PRICE_ID = "price_checkout_monthly";
  const buyer = await seedFreeAccount(pool, "selected-plans");
  const session = accountSession(buyer);
  const acquisition = await createRuntimeAcquisition(account);
  const activationKey = "activation-explicit-plans";
  await seedActivation(pool, activationKey);
  const options = { session, acquisitionId: acquisition.acquisitionId, activationKey, buyerCountry: "IN" };
  const monthly = await account.createCheckoutIntent({ ...options, selectedPlan: "pro_monthly" });
  const monthlySnapshot = (await pool.query(
    "select * from public.sidestream_checkout_intents where id = $1", [monthly.intentId],
  )).rows[0];
  assert.equal(monthlySnapshot.upgrade_pricing_snapshot_version, 3);
  assert.equal(monthlySnapshot.upgrade_pricing_experiment_id, "upgrade-plans-v1");
  assert.equal(monthlySnapshot.upgrade_pricing_decision_reason, "customer_choice");
  assert.equal(monthlySnapshot.upgrade_pricing_assignment_id, null);
  assert.equal(monthlySnapshot.offer_country, "IN");
  assert.equal(monthlySnapshot.offer_currency, "usd");
  assert.equal(Number(monthlySnapshot.offer_amount_minor), CURRENT_MONTHLY_AMOUNT);
  const checkoutOptions = (intent) => ({ ...intent, session, baseUrl: BASE_URL });
  const first = await account.createOrReuseCheckoutSession(checkoutOptions(monthly));
  assert.equal(first.ok, true);
  const monthlyWrite = stripe.sessionCreateWrites.at(-1);
  assert.equal(monthlyWrite.params.mode, "subscription");
  assert.equal(monthlyWrite.params.line_items[0].price, "price_checkout_monthly");
  assert.equal(monthlyWrite.params.metadata.sidestream_upgrade_variant, "pro_monthly");
  assert.equal(monthlyWrite.params.subscription_data.metadata.sidestream_upgrade_snapshot_version, "3");
  assert.match(monthlyWrite.params.custom_text.submit.message, /Renews monthly/);
  assert.match(monthlyWrite.params.custom_text.submit.message, /Pro: unlimited 4K downloads\. Social posts require Unlimited one-time\./);

  // Choosing the other plan must expire the open monthly Session, never send a
  // one-time buyer to a recurring contract because an activation was reused.
  const once = await account.createCheckoutIntent({ ...options, selectedPlan: "unlimited_one_time" });
  const second = await account.createOrReuseCheckoutSession(checkoutOptions(once));
  assert.equal(second.ok, true);
  assert.notEqual(second.url, first.url);
  assert.equal((await stripe.checkout.sessions.retrieve(monthlyWrite.session.id)).status, "expired");
  const onceWrite = stripe.sessionCreateWrites.at(-1);
  assert.equal(onceWrite.params.mode, "payment");
  assert.equal(onceWrite.params.line_items[0].price, "price_checkout_india");
  assert.equal(onceWrite.params.metadata.sidestream_upgrade_variant, "unlimited_one_time");
  assert.equal(onceWrite.params.metadata.sidestream_offer_amount_minor, "49900");
  assert.equal((await pool.query(
    "select upgrade_pricing_variant from public.sidestream_checkout_intents where id = $1", [monthly.intentId],
  )).rows[0].upgrade_pricing_variant, "pro_monthly");
  await assert.rejects(pool.query(
    "update public.sidestream_checkout_intents set upgrade_pricing_variant = 'unlimited_one_time' where id = $1", [monthly.intentId],
  ), /immutable/);
  // SQL CHECK must fail closed even when a partial v3 snapshot contains NULLs.
  await assert.rejects(pool.query(
    `insert into public.sidestream_checkout_intents
       (intent_kind, account_id, browser_token_hash, expires_at, acquisition_id, upgrade_pricing_snapshot_version)
     values ('account', $1, repeat('a',64), now() + interval '1 hour', $2, 3)`,
    [buyer.accountId, acquisition.acquisitionId],
  ), /upgrade_pricing_snapshot_valid/);
  assert.deepEqual((await pool.query(
    "select id from public.sidestream_upgrade_pricing_assignments where account_id = $1", [buyer.accountId],
  )).rows, []);
  assert.deepEqual((await pool.query(
    "select id from public.sidestream_upgrade_pricing_exposures where account_id = $1", [buyer.accountId],
  )).rows, []);

  // Missing exact monthly configuration cannot silently turn the choice into
  // a different billing model, and must not persist a payable intent.
  const retrieve = stripe.prices.retrieve;
  stripe.prices.retrieve = async (id) => {
    if (id.startsWith("price_checkout_monthly")) throw new Error("Monthly price missing");
    return retrieve(id);
  };
  const beforeMissing = stripe.sessionCreateWrites.length;
  await assert.rejects(account.createCheckoutIntent({ ...options, selectedPlan: "pro_monthly" }));
  stripe.prices.retrieve = retrieve;
  assert.equal(stripe.sessionCreateWrites.length, beforeMissing);
  assert.equal(Number((await pool.query(
    "select count(*) from public.sidestream_checkout_intents where account_id = $1", [buyer.accountId],
  )).rows[0].count), 2);

  stripe.complete(onceWrite.session.id, { email: buyer.email, name: "Selected Plan" });
  stripe.completeZeroTotal(onceWrite.session.id, "paid");
  onceWrite.session.metadata.sidestream_upgrade_variant = "pro_monthly";
  assert.deepEqual(await account.fulfillCheckoutSession(onceWrite.session.id, activationKey), {
    fulfilled: false, reason: "selected_plan_snapshot_mismatch",
  });
  onceWrite.session.metadata.sidestream_upgrade_variant = "unlimited_one_time";
  const fulfilled = await account.fulfillCheckoutSession(onceWrite.session.id, activationKey);
  assert.equal(fulfilled.fulfilled, true, JSON.stringify(fulfilled));
  const onceLicense = (await pool.query(
    "select * from public.sidestream_licenses where account_id = $1", [buyer.accountId],
  )).rows[0];
  assert.equal(onceLicense.features.purchase_plan, "unlimited_one_time");
  const summarize = (license) => account.__buildLicenseSummary({
    status: license.status, planKey: license.plan_key, entitlementStatus: license.entitlement_status,
    features: license.features,
  });
  assert.equal(summarize(onceLicense).socialDownloads, true);

  const proBuyer = await seedFreeAccount(pool, "selected-pro-fulfillment");
  const proSession = accountSession(proBuyer);
  const proActivation = "activation-selected-pro";
  await seedActivation(pool, proActivation);
  const proOptions = {
    session: proSession, acquisitionId: acquisition.acquisitionId, activationKey: proActivation, buyerCountry: "US",
  };
  const originalOnce = await account.createCheckoutIntent({ ...proOptions, selectedPlan: "unlimited_one_time" });
  assert.equal((await account.createOrReuseCheckoutSession({ ...originalOnce, session: proSession, baseUrl: BASE_URL })).ok, true);
  const originalOnceWrite = stripe.sessionCreateWrites.at(-1);
  assert.equal(originalOnceWrite.params.mode, "payment");
  assert.equal(originalOnceWrite.session.amount_total, CURRENT_GLOBAL_AMOUNT);
  const proIntent = await account.createCheckoutIntent({ ...proOptions, selectedPlan: "pro_monthly" });
  assert.equal((await account.createOrReuseCheckoutSession({ ...proIntent, session: proSession, baseUrl: BASE_URL })).ok, true);
  const proWrite = stripe.sessionCreateWrites.at(-1);
  assert.equal(proWrite.params.mode, "subscription");
  assert.notEqual(proWrite.session.id, originalOnceWrite.session.id);
  assert.equal((await stripe.checkout.sessions.retrieve(originalOnceWrite.session.id)).status, "expired");
  stripe.complete(proWrite.session.id, { email: proBuyer.email, name: "Pro" });
  const truth = await stripe.checkout.sessions.retrieve(proWrite.session.id);
  const metadata = { ...proWrite.params.subscription_data.metadata };
  stripe.subscriptions = { retrieve: async () => ({
    id: truth.subscription, customer: truth.customer, livemode: false, status: "active",
    collection_method: "charge_automatically", latest_invoice: truth.invoice,
    cancel_at_period_end: false, metadata,
    items: { data: [{ quantity: 1, price: "price_checkout_monthly", current_period_end: Math.floor(Date.now() / 1000) + 2592000 }], has_more: false },
  }) };
  stripe.invoices = { retrieve: async () => ({
    id: truth.invoice, customer: truth.customer, subscription: truth.subscription, livemode: false,
    collection_method: "charge_automatically", currency: "usd", status: "paid", paid: true,
    amount_due: CURRENT_MONTHLY_AMOUNT, amount_paid: CURRENT_MONTHLY_AMOUNT,
    amount_remaining: 0, total: CURRENT_MONTHLY_AMOUNT,
    total_discount_amounts: [],
    billing_reason: "subscription_create",
    lines: { data: [{ quantity: 1, currency: "usd", amount: CURRENT_MONTHLY_AMOUNT,
      discount_amounts: [],
      parent: { type: "subscription_item_details", subscription_item_details: { subscription: truth.subscription } },
      pricing: { type: "price_details", price_details: { price: "price_checkout_monthly", product: "prod_checkout_test" } },
    }], has_more: false },
    parent: { type: "subscription_details", subscription_details: { subscription: truth.subscription, metadata } },
    payments: { data: [{
      id: "inpay_selected_pro", invoice: truth.invoice, livemode: false, currency: "usd",
      amount_requested: CURRENT_MONTHLY_AMOUNT, amount_paid: CURRENT_MONTHLY_AMOUNT, status: "paid",
      payment: { type: "payment_intent", payment_intent: {
        id: "pi_selected_pro", customer: truth.customer, livemode: false, currency: "usd",
        amount: CURRENT_MONTHLY_AMOUNT, amount_received: CURRENT_MONTHLY_AMOUNT, status: "succeeded",
      } },
    }], has_more: false },
  }) };
  metadata.sidestream_upgrade_variant = "unlimited_one_time";
  const invalidPro = await account.fulfillCheckoutSession(truth.id);
  assert.equal(invalidPro.fulfilled, false);
  assert.equal(invalidPro.reason, "subscription_identity_mismatch");
  metadata.sidestream_upgrade_variant = "pro_monthly";
  const selectedIntentId = metadata.sidestream_checkout_intent_id;
  delete metadata.sidestream_checkout_intent_id;
  assert.equal((await account.fulfillCheckoutSession(truth.id)).reason, "selected_plan_snapshot_mismatch");
  metadata.sidestream_checkout_intent_id = selectedIntentId;
  const proFulfilled = await account.fulfillCheckoutSession(truth.id);
  assert.equal(proFulfilled.fulfilled, true, JSON.stringify(proFulfilled));
  const proLicense = (await pool.query(
    "select * from public.sidestream_licenses where account_id = $1", [proBuyer.accountId],
  )).rows[0];
  assert.equal(proLicense.features.purchase_plan, "pro_monthly");
  assert.deepEqual(Object.fromEntries(["active", "purchasePlan", "maxVideoHeight", "socialDownloads"].map(
    key => [key, summarize(proLicense)[key]],
  )), { active: true, purchasePlan: "pro_monthly", maxVideoHeight: 2160, socialDownloads: false });
  assert.equal(summarize({ ...proLicense, features: {} }).purchasePlan, "legacy_paid");
  assert.equal(summarize({ ...proLicense, features: {} }).socialDownloads, true);
  assert.equal(summarize({ ...proLicense, entitlement_status: "revoked" }).maxVideoHeight, 1080);
}

class RecordingStripe {
  #customersByKey = new Map();
  #sessionsByKey = new Map();
  #sessions = new Map();

  constructor() {
    this.writes = [];
    this.reads = [];
    this.customers = {
      retrieve: async (customerId) => {
        this.reads.push({ operation: "customers.retrieve", customerId });
        return { id: customerId, email: null, name: null };
      },
      create: async (params, options = {}) => {
        const key = options.idempotencyKey || `unkeyed-${this.writes.length}`;
        if (this.#customersByKey.has(key)) return this.#customersByKey.get(key);
        const customer = { id: `cus_recorded_${this.#customersByKey.size + 1}`, ...params };
        this.#customersByKey.set(key, customer);
        this.writes.push({ operation: "customers.create", params, options, customer });
        await Promise.resolve();
        return customer;
      },
    };
    this.prices = {
      retrieve: async (priceId) => {
        this.reads.push({ operation: "prices.retrieve", priceId });
        const india = priceId.startsWith("price_checkout_india");
        const brazil = priceId.startsWith("price_checkout_brazil");
        const southKorea = priceId.startsWith("price_checkout_south_korea");
        const monthly = priceId.startsWith("price_checkout_monthly");
        const annual = priceId.startsWith("price_checkout_annual");
        return {
          id: priceId,
          active: true,
          livemode: false,
          product: "prod_checkout_test",
          unit_amount: priceId.endsWith("_wrong_amount")
            ? 49901
            : monthly ? CURRENT_MONTHLY_AMOUNT : annual ? 1999 : india ? 49900 : brazil ? 2500 : southKorea ? 24900 : CURRENT_GLOBAL_AMOUNT,
          currency: india ? "inr" : brazil ? "brl" : southKorea ? "krw" : "usd",
          type: monthly || annual ? "recurring" : "one_time",
          recurring: monthly || annual
            ? {
                interval: annual ? "year" : "month",
                interval_count: 1,
                usage_type: "licensed",
              }
            : null,
          lookup_key: monthly || annual
            ? annual
              ? "sidestream_pro_annual_usd_1999"
              : `sidestream_pro_monthly_usd_${CURRENT_MONTHLY_AMOUNT}`
            : india || brazil || southKorea
            ? null
            : `sidestream_pro_once_${CURRENT_GLOBAL_AMOUNT}`,
        };
      },
      list: async () => ({ data: [] }),
      create: async () => {
        throw new Error("Configured Checkout test Price should prevent Price creation");
      },
    };
    this.products = {
      retrieve: async () => ({
        id: "prod_checkout_test",
        active: true,
        livemode: false,
        default_price: "price_checkout_test",
      }),
    };
    this.paymentIntents = {
      retrieve: async (paymentIntentId) => {
        this.reads.push({ operation: "paymentIntents.retrieve", paymentIntentId });
        const session = [...this.#sessions.values()].find(
          (candidate) => candidate.payment_intent === paymentIntentId,
        );
        if (!session) throw new Error(`Unknown Stripe test PaymentIntent ${paymentIntentId}`);
        return {
          id: paymentIntentId,
          customer: session.customer,
          amount_received: session.amount_total,
          currency: session.currency,
          status: "succeeded",
          metadata: { ...session.metadata },
          latest_charge: `ch_${paymentIntentId.slice(3)}`,
        };
      },
    };
    this.charges = {
      retrieve: async (chargeId) => {
        this.reads.push({ operation: "charges.retrieve", chargeId });
        const paymentIntentId = `pi_${chargeId.slice(3)}`;
        const session = [...this.#sessions.values()].find(
          (candidate) => candidate.payment_intent === paymentIntentId,
        );
        if (!session) throw new Error(`Unknown Stripe test Charge ${chargeId}`);
        return {
          id: chargeId,
          customer: session.customer,
          payment_intent: paymentIntentId,
          currency: session.currency,
          amount_refunded: 0,
          paid: true,
          disputed: false,
        };
      },
    };
    this.disputes = {
      list: async () => ({ data: [], has_more: false }),
    };
    this.checkout = {
      sessions: {
        create: async (params, options = {}) => {
          const key = options.idempotencyKey || `unkeyed-${this.writes.length}`;
          if (this.#sessionsByKey.has(key)) return clone(this.#sessionsByKey.get(key));
          const id = `cs_recorded_${this.#sessionsByKey.size + 1}`;
          const customer = params.customer || `cus_checkout_${this.#sessionsByKey.size + 1}`;
          const expiresAt = params.expires_at || Math.floor(Date.now() / 1_000) + 86_400;
          const india = params.line_items[0].price === "price_checkout_india";
          const brazil = params.line_items[0].price === "price_checkout_brazil";
          const southKorea = params.line_items[0].price ===
            "price_checkout_south_korea";
          const monthly = params.line_items[0].price.startsWith(
            "price_checkout_monthly",
          );
          const annual = params.line_items[0].price.startsWith(
            "price_checkout_annual",
          );
          const amount = monthly ? CURRENT_MONTHLY_AMOUNT : annual ? 1999 : india ? 49900 : brazil ? 2500 : southKorea ? 24900 : CURRENT_GLOBAL_AMOUNT;
          const currency = india ? "inr" : brazil ? "brl" : southKorea ? "krw" : "usd";
          const session = {
            id,
            livemode: false,
            created: Math.floor(Date.now() / 1000),
            client_reference_id: params.client_reference_id,
            invoice: params.mode === "subscription" ? `in_${id}` : null,
            url: `https://checkout.stripe.test/${id}`,
            mode: params.mode,
            status: "open",
            payment_status: "unpaid",
            allow_promotion_codes: params.allow_promotion_codes ?? null,
            customer,
            customer_details: null,
            customer_email: null,
            payment_intent: params.mode === "payment" ? `pi_${id}` : null,
            amount_subtotal: amount,
            amount_total: amount,
            currency,
            total_details: {
              amount_discount: 0,
              amount_shipping: 0,
              amount_tax: 0,
            },
            subscription: params.mode === "subscription" ? `sub_${id}` : null,
            expires_at: expiresAt,
            metadata: { ...(params.metadata || {}) },
            line_items: {
              data: [{
                quantity: 1,
                price: {
                  id: params.line_items[0].price,
                  product: "prod_checkout_test",
                },
              }],
              has_more: false,
            },
          };
          this.#sessionsByKey.set(key, session);
          this.#sessions.set(id, session);
          this.writes.push({
            operation: "checkout.sessions.create",
            params,
            options,
            session,
          });
          await Promise.resolve();
          return clone(session);
        },
        retrieve: async (sessionId) => {
          this.reads.push({ operation: "checkout.sessions.retrieve", sessionId });
          const session = this.#sessions.get(sessionId);
          if (!session) throw new Error(`Unknown Stripe test Session ${sessionId}`);
          return clone(session);
        },
        expire: async (sessionId, _params, options = {}) => {
          const session = this.#sessions.get(sessionId);
          if (!session) throw new Error(`Unknown Stripe test Session ${sessionId}`);
          session.status = "expired";
          this.writes.push({
            operation: "checkout.sessions.expire",
            sessionId,
            options,
          });
          return clone(session);
        },
      },
    };
  }

  complete(sessionId, profile) {
    const session = this.#sessions.get(sessionId);
    if (!session) throw new Error(`Unknown Stripe test Session ${sessionId}`);
    session.status = "complete";
    session.payment_status = "paid";
    session.customer_details = { email: profile.email, name: profile.name };
    session.customer_email = profile.email;
  }

  setAcquisitionId(sessionId, acquisitionId) {
    const session = this.#sessions.get(sessionId);
    if (!session) throw new Error(`Unknown Stripe test Session ${sessionId}`);
    session.metadata.sidestream_acquisition_id = acquisitionId;
  }

  setAllowPromotionCodes(sessionId, value) {
    const session = this.#sessions.get(sessionId);
    if (!session) throw new Error(`Unknown Stripe test Session ${sessionId}`);
    session.allow_promotion_codes = value;
  }

  completeZeroTotal(sessionId, paymentStatus = "no_payment_required") {
    const session = this.#sessions.get(sessionId);
    if (!session) throw new Error(`Unknown Stripe test Session ${sessionId}`);
    session.payment_status = paymentStatus;
    session.payment_intent = null;
    session.amount_total = 0;
    session.total_details.amount_discount = session.amount_subtotal;
  }

  expireExternally(sessionId) {
    const session = this.#sessions.get(sessionId);
    if (!session) throw new Error(`Unknown Stripe test Session ${sessionId}`);
    session.status = "expired";
  }

  countWrites(operation) {
    return this.writes.filter((entry) => entry.operation === operation).length;
  }

  get sessionCreateWrites() {
    return this.writes.filter((entry) => entry.operation === "checkout.sessions.create");
  }
}

test("a stale configured Price falls through to the current exact lookup Price", async () => {
  const environmentSnapshot = snapshotEnvironment(CONTROLLED_ENVIRONMENT);
  let runtimeModules;
  try {
    configureRuntime("postgresql://unused.invalid/sidestream");
    const stripe = new RecordingStripe();
    stripe.prices.retrieve = async (priceId) => ({
      id: priceId,
      active: true,
      product: "prod_checkout_test",
      unit_amount: 3499,
      currency: "usd",
      recurring: null,
      lookup_key: "sidestream_pro_once_3499",
    });
    stripe.prices.list = async (params) => ({
      data: params.lookup_keys
        ? [{
            id: "price_checkout_current",
            active: true,
            product: "prod_checkout_test",
            unit_amount: CURRENT_GLOBAL_AMOUNT,
            currency: "usd",
            recurring: null,
            lookup_key: `sidestream_pro_once_${CURRENT_GLOBAL_AMOUNT}`,
          }]
        : [],
    });
    runtimeModules = await loadRuntimeModules();
    runtimeModules.account.__setCheckoutAbuseStripeClient(stripe);

    assert.equal(
      await runtimeModules.account.getSidestreamProPriceId(),
      "price_checkout_current",
    );
  } finally {
    if (runtimeModules) {
      runtimeModules.account.__setCheckoutAbuseStripeClient(null);
      await rm(runtimeModules.temporaryModuleDirectory, {
        recursive: true,
        force: true,
      });
    }
    restoreEnvironment(environmentSnapshot);
  }
});

function rateLimitResult(allowed) {
  return {
    allowed,
    limit: 8,
    remaining: allowed ? 7 : 0,
    retryAfterSeconds: allowed ? 0 : 47,
    resetAt: "2026-07-14T12:15:00.000Z",
  };
}

function accountSession(options = {}) {
  return {
    accountId: options.accountId || "22222222-2222-4222-8222-222222222222",
    email: options.email || "buyer@example.com",
    name: "Checkout Buyer",
    avatarUrl: "",
    stripeCustomerId: options.stripeCustomerId || "",
    license: {
      active: Boolean(options.active),
      plan: options.active ? "sidestream_pro" : "free",
      status: options.active ? "active" : "free",
      currentPeriodEnd: "",
      cancelAtPeriodEnd: false,
      graceUntil: "",
      features: {},
    },
  };
}

async function seedFreeAccount(pool, label) {
  const result = await pool.query(
    `
      insert into public.sidestream_accounts (
        google_sub, email, display_name, stripe_customer_id
      ) values ($1, $2, $3, null)
      returning id, email
    `,
    [`google-${label}`, `${label}@example.com`, label],
  );
  return { accountId: result.rows[0].id, email: result.rows[0].email };
}

async function seedActivation(pool, activationKey) {
  await pool.query(
    `
      insert into public.sidestream_activation_sessions (
        activation_key, device_id_hash, app_version, build_channel,
        source, status, expires_at, created_at, updated_at
      ) values (
        $1, $2, '1.0.13', 'stable', 'checkout-abuse-test',
        'pending', now() + interval '3 hours', now(), now()
      )
    `,
    [activationKey, "a".repeat(64)],
  );
}

async function applyMigrations(pool) {
  const migrations = (await readdir(migrationsDirectory))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  for (const migration of migrations) {
    await pool.query(await readFile(join(migrationsDirectory, migration), "utf8"));
  }
  assert.ok(migrations.includes("20260713203000_add_checkout_intents.sql"));
}

async function loadRuntimeModules() {
  const temporaryModuleDirectory = await mkdtemp(
    join(repositoryRoot, "tests", ".checkout-abuse-modules-"),
  );
  try {
    const imports = {
      "./entitlement.js": pathToFileURL(
        join(repositoryRoot, "api", "_lib", "entitlement.ts"),
      ).href,
      "./checkout-offers.js": pathToFileURL(
        join(repositoryRoot, "api", "_lib", "checkout-offers.ts"),
      ).href,
      "./upgrade-pricing-experiment.js": pathToFileURL(
        join(repositoryRoot, "api", "_lib", "upgrade-pricing-experiment.ts"),
      ).href,
      "./device-policy.js": pathToFileURL(
        join(repositoryRoot, "api", "_lib", "device-policy.ts"),
      ).href,
      "./license-environment.js": pathToFileURL(
        join(repositoryRoot, "api", "_lib", "license-environment.ts"),
      ).href,
      "./license-entitlement-sql.js": pathToFileURL(
        join(repositoryRoot, "api", "_lib", "license-entitlement-sql.ts"),
      ).href,
      "./acquisition-cookie.js": pathToFileURL(
        join(repositoryRoot, "api", "_lib", "acquisition-cookie.ts"),
      ).href,
      "./acquisition-handoff.js": pathToFileURL(
        join(repositoryRoot, "api", "_lib", "acquisition-handoff.ts"),
      ).href,
      "./customer-identity.js": pathToFileURL(
        join(repositoryRoot, "api", "_lib", "customer-identity.ts"),
      ).href,
      "./postgres.js": pathToFileURL(
        join(repositoryRoot, "api", "_lib", "postgres.ts"),
      ).href,
    };
    const pricingSourceUrl = imports["./upgrade-pricing-experiment.js"];
    const pricingFixturePath = join(temporaryModuleDirectory, "pricing-fixture.mjs");
    await writeFile(pricingFixturePath, `
export * from ${JSON.stringify(pricingSourceUrl)};
import * as pricing from ${JSON.stringify(pricingSourceUrl)};
let historical = false;
export function setHistoricalExperiment(value) { historical = value; }
export function decideNewCheckoutPricing(options) {
  return historical
    ? pricing.decideUpgradePricing({ ...options, enabled: true, rolloutBasisPoints: 10000 })
    : pricing.decideNewCheckoutPricing(options);
}
`);
    imports["./upgrade-pricing-experiment.js"] = pathToFileURL(pricingFixturePath).href;
    const pricingFixture = await import(imports["./upgrade-pricing-experiment.js"]);
    imports["./maintenance.js"] = pathToFileURL(await writeAdaptedModule(
      temporaryModuleDirectory,
      "maintenance",
      join(repositoryRoot, "api", "_lib", "maintenance.ts"),
      { "./postgres.js": imports["./postgres.js"] },
    )).href;
    imports["./paid-acquisition.js"] = pathToFileURL(await writeAdaptedModule(
      temporaryModuleDirectory,
      "paid-acquisition",
      join(repositoryRoot, "api", "_lib", "paid-acquisition.ts"),
      { "./postgres.js": imports["./postgres.js"] },
    )).href;
    imports["./acquisition-integrity.js"] = pathToFileURL(await writeAdaptedModule(
      temporaryModuleDirectory,
      "acquisition-integrity",
      join(repositoryRoot, "api", "_lib", "acquisition-integrity.ts"),
      {
        "./license-environment.js": imports["./license-environment.js"],
        "./postgres.js": imports["./postgres.js"],
      },
    )).href;
    const acquisitionModulePath = await writeAdaptedModule(
      temporaryModuleDirectory,
      "acquisition-browser",
      join(repositoryRoot, "api", "acquisition", "_lib.ts"),
      {
        "../_lib/acquisition-handoff.js": imports["./acquisition-handoff.js"],
        "../_lib/acquisition-integrity.js": imports["./acquisition-integrity.js"],
      },
    );
    const acquisition = await import(
      `${pathToFileURL(acquisitionModulePath).href}?checkout-abuse=1`
    );
    let source = await readFile(
      join(repositoryRoot, "api", "_lib", "account.ts"),
      "utf8",
    );
    source = replaceImports(source, imports);
    source += `
export { buildLicenseSummary as __buildLicenseSummary };
export function __setCheckoutAbuseStripeClient(value: Stripe | null) {
  stripeClient = value;
}
`;
    const modulePath = join(temporaryModuleDirectory, "account-under-test.ts");
    await writeFile(modulePath, source, { mode: 0o600 });
    const account = await import(`${pathToFileURL(modulePath).href}?checkout-abuse=1`);
    return { account, acquisition, pricingFixture, temporaryModuleDirectory };
  } catch (error) {
    await rm(temporaryModuleDirectory, { recursive: true, force: true });
    throw error;
  }
}

async function writeAdaptedModule(directory, name, sourcePath, replacements) {
  const source = replaceImports(await readFile(sourcePath, "utf8"), replacements);
  const destination = join(directory, `${name}-under-test.ts`);
  await writeFile(destination, source, { mode: 0o600 });
  return destination;
}

function replaceImports(source, imports) {
  let replaced = source;
  for (const [original, replacement] of Object.entries(imports)) {
    assert.match(replaced, new RegExp(escapeRegExp(JSON.stringify(original))));
    replaced = replaced.replaceAll(JSON.stringify(original), JSON.stringify(replacement));
  }
  return replaced;
}

function configureRuntime(connectionString) {
  for (const name of CONTROLLED_ENVIRONMENT) delete process.env[name];
  process.env.SIDESTREAM_POSTGRES_URL = connectionString;
  process.env.SIDESTREAM_LICENSE_HASH_SECRET = TEST_SECRET;
  process.env.SIDESTREAM_ANONYMOUS_ACQUISITION_SECRET = TEST_SECRET;
  process.env.SIDESTREAM_RATE_LIMIT_HASH_SECRET = TEST_SECRET;
  process.env.SIDESTREAM_PRO_PRODUCT_ID = "prod_checkout_test";
  process.env.SIDESTREAM_PRO_PRICE_ID = "price_checkout_test";
  process.env.SIDESTREAM_BASE_URL = BASE_URL;
  process.env.STRIPE_SECRET_KEY = "sk_test_checkout_abuse";
  process.env.VERCEL_ENV = "production";
  process.env.POSTGRES_SSL = "0";
  process.env.POSTGRES_POOL_MAX = "12";
}

async function createRuntimeAcquisition(account) {
  return account.resolveRequiredCheckoutAcquisition(
    { headers: {} },
    createHeaderResponse(),
    { now: new Date("2026-08-03T12:00:00.000Z") },
  );
}

function createHeaderResponse() {
  const headers = new Map();
  return {
    getHeader(name) {
      return headers.get(String(name).toLowerCase());
    },
    setHeader(name, value) {
      headers.set(String(name).toLowerCase(), value);
    },
  };
}

async function assertPaidActivationIdentitySnapshot(account, pool) {
  const pair = { installIdHash: "a".repeat(64), installerReceiptIdHash: "b".repeat(64) };
  const payload = { deviceId: "paid-snapshot-device", source: "paid-acquisition-mc-v1", ...pair };
  const started = await account.createActivationSession({ headers: { host: "sidestream.test" } }, payload);
  const url = new URL(started.restoreUrl);
  assert.deepEqual([...url.searchParams.keys()], ["activation"]);
  assert.equal(url.pathname, "/api/activation/paid-claim");
  const snapshot = await pool.query(`
    select identity.* from public.sidestream_paid_activation_installation_identity identity
    join public.sidestream_activation_sessions activation on activation.id = identity.activation_id
    where activation.activation_key = $1`, [started.activationKey]);
  assert.equal(snapshot.rows.length, 1);
  const row = snapshot.rows[0];
  assert.equal(row.license_namespace, "production");
  assert.equal(row.install_id_hash, pair.installIdHash);
  assert.equal(row.installer_receipt_id_hash, pair.installerReceiptIdHash);
  await assert.rejects(pool.query(`update public.sidestream_paid_activation_installation_identity
    set install_id_hash = $2 where activation_id = $1`, [row.activation_id, "c".repeat(64)]), /immutable/);
  await assert.rejects(pool.query(`insert into public.sidestream_paid_activation_installation_identity
    (activation_id, license_namespace, install_id_hash, installer_receipt_id_hash)
    values ($1, 'test', $2, $3)`, [row.activation_id, pair.installIdHash, pair.installerReceiptIdHash]), /duplicate key/);
  const replay = await account.getActivationStatus(started.activationKey, payload.deviceId, {
    identity: { installIdHash: "c".repeat(64), installerReceiptIdHash: "d".repeat(64) },
  });
  assert.equal(replay.status, "pending");
  const unchanged = await pool.query(`select * from public.sidestream_paid_activation_installation_identity
    where activation_id = $1`, [row.activation_id]);
  assert.deepEqual(unchanged.rows, snapshot.rows);
  const count = await pool.query("select count(*)::int as count from public.sidestream_paid_activation_installation_identity");
  await account.createActivationSession({ headers: { host: "sidestream.test" } }, { ...payload, source: "plugin" });
  await account.createActivationSession({ headers: { host: "sidestream.test" } }, { deviceId: "legacy-paid-device", source: payload.source });
  const final = await pool.query("select count(*)::int as count from public.sidestream_paid_activation_installation_identity");
  assert.equal(final.rows[0].count, count.rows[0].count);
}

async function startEphemeralPostgres() {
  const initdb = await findExecutable("initdb");
  const pgCtl = await findExecutable("pg_ctl");
  const root = await mkdtemp(join(tmpdir(), "sidestream-checkout-abuse-pg-"));
  const dataDirectory = join(root, "data");
  const logPath = join(root, "postgres.log");
  const port = await reservePort();
  try {
    execFileSync(initdb, [
      "--pgdata", dataDirectory,
      "--username", "postgres",
      "--auth", "trust",
      "--encoding", "UTF8",
      "--no-locale",
      "--no-sync",
    ], { stdio: "pipe" });
    execFileSync(pgCtl, [
      "--pgdata", dataDirectory,
      "--log", logPath,
      "--options", `-F -p ${port} -h 127.0.0.1 -k /tmp`,
      "--wait", "--timeout", "20", "start",
    ], { stdio: "pipe" });
  } catch (error) {
    const log = await readFile(logPath, "utf8").catch(() => "");
    await rm(root, { recursive: true, force: true });
    throw new Error(`Unable to start disposable Postgres: ${error.message}\n${log}`);
  }

  let stopped = false;
  return {
    connectionString: `postgresql://postgres@127.0.0.1:${port}/postgres?sslmode=disable`,
    async stop() {
      if (stopped) return;
      stopped = true;
      try {
        execFileSync(pgCtl, [
          "--pgdata", dataDirectory,
          "--wait", "--timeout", "20", "--mode", "immediate", "stop",
        ], { stdio: "pipe" });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  };
}

async function findExecutable(name) {
  for (const directory of (process.env.PATH || "").split(":")) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try {
      await access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Keep searching PATH.
    }
  }
  throw new Error(`${name} is required for the self-contained Checkout abuse test`);
}

async function reservePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve, reject) => server.close((error) => {
    if (error) reject(error);
    else resolve();
  }));
  if (!port) throw new Error("Unable to reserve a local Postgres port");
  return port;
}

function snapshotEnvironment(names) {
  return new Map(names.map((name) => [name, process.env[name]]));
}

function restoreEnvironment(snapshot) {
  for (const [name, value] of snapshot) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

function cleanString(value, maxLength = 240) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function methodNotAllowed(response, allowedMethods) {
  response.setHeader("Allow", allowedMethods);
  return sendJson(response, 405, { error: "Method not allowed" });
}

function sendJson(response, statusCode, payload) {
  response.statusCode = statusCode;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.end(JSON.stringify(payload));
}

function applyRateLimitHeaders(response, result) {
  response.setHeader("RateLimit-Limit", String(result.limit));
  response.setHeader("RateLimit-Remaining", String(result.remaining));
  response.setHeader("RateLimit-Reset", result.resetAt);
  if (!result.allowed) response.setHeader("Retry-After", String(result.retryAfterSeconds));
}

function sendRateLimitExceeded(response, result) {
  applyRateLimitHeaders(response, result);
  return sendJson(response, 429, {
    error: "Too many requests",
    code: "rate_limited",
    retryAfterSeconds: result.retryAfterSeconds,
  });
}

function redirect(response, location, statusCode = 303) {
  response.statusCode = statusCode;
  response.setHeader("Location", location);
  response.setHeader("Cache-Control", "no-store");
  response.end();
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

function clone(value) {
  return structuredClone(value);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function assertUuid(value) {
  assert.match(value, /^[0-9a-f]{8}-[0-9a-f-]{27}$/i);
  return value;
}
