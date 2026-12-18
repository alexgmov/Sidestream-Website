import type { ServerResponse } from "node:http";
import {
  cleanString,
  createCheckoutIntent,
  createOrReuseCheckoutSession,
  getBaseUrl,
  getClientIp,
  getSession,
  getTrustedCheckoutCountry,
  methodNotAllowed,
  recordAuthenticatedAccountAcquisition,
  redirect,
  resolveRequiredCheckoutAcquisition,
  sendJson,
  type AccountRequest,
  type SelectedUpgradePlan,
} from "../_lib/account.js";
import { isLegacyVercelHost } from "../_lib/entitlement.js";
import {
  applyRateLimitHeaders,
  consumeRateLimit,
  sendRateLimitExceeded,
} from "../_lib/rate-limit.js";

export default async function handler(
  request: AccountRequest,
  response: ServerResponse,
) {
  const method = (request.method || "GET").toUpperCase();
  if (method !== "GET") return methodNotAllowed(response, "GET");

  const baseUrl = getBaseUrl(request);
  const requestUrl = new URL(request.url || "/api/checkout/start", baseUrl);
  const planValues = requestUrl.searchParams.getAll("plan");
  if (planValues.length > 1 || (planValues.length === 1 &&
    !["pro_monthly", "unlimited_one_time"].includes(planValues[0]))) {
    return sendJson(response, 400, { error: "Invalid plan", code: "invalid_plan" });
  }
  const selectedPlan = planValues[0] as SelectedUpgradePlan | undefined;
  const activationKey = cleanString(requestUrl.searchParams.get("activation"), 160);
  const handoffValues = requestUrl.searchParams.getAll("handoff");
  const handoffToken = handoffValues.length === 1 ? handoffValues[0] : "";

  if (isLegacyVercelHost(request.headers.host)) {
    const canonicalCheckout = new URL("/api/checkout/start", baseUrl);
    if (!isLegacyVercelHost(canonicalCheckout.host)) {
      if (activationKey) canonicalCheckout.searchParams.set("activation", activationKey);
      if (handoffToken) canonicalCheckout.searchParams.set("handoff", handoffToken);
      if (selectedPlan) canonicalCheckout.searchParams.set("plan", selectedPlan);
      return redirect(response, canonicalCheckout.toString(), 302);
    }
  }

  const session = await getSession(request);
  // Existing access recovery does not create a purchase or new attribution.
  if (session?.license.active) {
    if (activationKey) {
      const restoreUrl = new URL("/api/activation/claim", baseUrl);
      restoreUrl.searchParams.set("activation", activationKey);
      return redirect(response, restoreUrl.toString(), 302);
    }
    const accountUrl = new URL("/account.html", baseUrl);
    accountUrl.searchParams.set("checkout", "already_owned");
    return redirect(response, accountUrl.toString(), 302);
  }

  const redirectToSignIn = (acceptedHandoffToken = "") => {
    const nextUrl = new URL("/api/checkout/start", baseUrl);
    if (activationKey) nextUrl.searchParams.set("activation", activationKey);
    if (selectedPlan) nextUrl.searchParams.set("plan", selectedPlan);
    if (acceptedHandoffToken) nextUrl.searchParams.set("handoff", acceptedHandoffToken);
    const signInUrl = new URL("/api/auth/google/start", baseUrl);
    signInUrl.searchParams.set("next", `${nextUrl.pathname}${nextUrl.search}`);
    return redirect(response, signInUrl.toString(), 302);
  };

  let acquisition;
  try {
    acquisition = await resolveRequiredCheckoutAcquisition(request, response, {
      handoffToken,
    });
  } catch (error) {
    if (!session) {
      // Establish identity before deciding whether this is an existing owner's
      // recovery. New purchases still require intact acquisition after login.
      console.warn("[sidestream checkout] acquisition resolution skipped before sign-in");
      return redirectToSignIn();
    }
    console.error("[sidestream checkout] acquisition resolution failed", error);
    return sendJson(response, 503, {
      error: "Checkout acquisition unavailable",
      code: "acquisition_unavailable",
    });
  }

  if (!session) {
    return redirectToSignIn(acquisition.acceptedHandoffToken);
  }

  try {
    await recordAuthenticatedAccountAcquisition({
      acquisitionId: acquisition.acquisitionId,
      accountId: session.accountId,
    });
  } catch (error) {
    console.error("[sidestream checkout] authentication acquisition failed", error);
    return sendJson(response, 503, {
      error: "Checkout acquisition unavailable",
      code: "acquisition_unavailable",
    });
  }

  const rateLimit = await consumeRateLimit({
    scope: "checkout:start",
    dimensions: [
      { name: "account", value: session.accountId, limit: 8 },
      { name: "ip", value: getClientIp(request) || "unknown-client", limit: 20 },
    ],
    windowSeconds: 15 * 60,
  });
  if (!rateLimit.allowed) return sendRateLimitExceeded(response, rateLimit);
  applyRateLimitHeaders(response, rateLimit);

  const intent = await createCheckoutIntent({
    acquisitionId: acquisition.acquisitionId,
    activationKey,
    buyerCountry: getTrustedCheckoutCountry(request.headers),
    ...(selectedPlan ? { selectedPlan } : {}),
    session,
  });
  if (!intent) {
    return sendJson(response, 409, {
      error: "Checkout unavailable",
      code: "checkout_unavailable",
    });
  }

  const result = await createOrReuseCheckoutSession({
    intentId: intent.intentId,
    browserToken: intent.browserToken,
    session,
    baseUrl,
  });
  if (!result.ok) {
    return sendJson(response, result.statusCode, {
      error: result.error,
      code: result.code,
      ...(result.code === "active_license"
        ? { accountUrl: "/account.html", restoreUrl: "/api/activation/claim" }
        : {}),
    });
  }

  return redirect(response, result.url);
}
