import type { JWTPayload, JWTHeaderParameters } from "jose";
import { loadJwtVerify, loadDecodeJwt, loadDecodeProtectedHeader } from "./jose";

interface LicenseJWTPayload extends JWTPayload {
  license_id?: string;
}
import {
  ExecutionContext,
  HandlerAction,
  HandlerResult,
  LicenseTokenInvalidReason,
  LicenseTokenVerificationResult,
  FetchOptions,
} from "./types";
import { connectBackend, withFastlyBackend } from "./fastly-backend";
import { fetchPlatformJwks, clearJwksCache, JwksKeyNotFoundError } from "./jwks";
import { recordEvent } from "./events";
import { SDK_USER_AGENT } from "./version";
import { toEventProperties } from "./headers";

const stripTrailingSlash = (value: string) => value.trim().replace(/\/+$/, "");

/** Whether `audience` covers `requestUrl`: same origin, and the same path or one below it. */
function audienceCoversUrl(audience: string, requestUrl: string): boolean {
  let audienceUrl: URL;
  let url: URL;
  try {
    audienceUrl = new URL(audience);
    url = new URL(requestUrl);
  } catch {
    return false;
  }
  // Schemes without an origin all serialize to "null", so they would match each other.
  if (audienceUrl.origin === "null" || audienceUrl.origin !== url.origin) return false;

  const basePath = stripTrailingSlash(audienceUrl.pathname);
  return url.pathname === basePath || url.pathname.startsWith(`${basePath}/`);
}

function reasonToErrorDescription(reason: LicenseTokenInvalidReason): string {
  switch (reason) {
    case LicenseTokenInvalidReason.MISSING_TOKEN:
      return "Authorization header missing or malformed";
    case LicenseTokenInvalidReason.INVALID_ALG:
      return "Unsupported token algorithm";
    case LicenseTokenInvalidReason.EXPIRED:
      return "The license token has expired";
    case LicenseTokenInvalidReason.SIGNATURE_VERIFICATION_FAILED:
      return "The license token signature is invalid";
    case LicenseTokenInvalidReason.INVALID_HEADER:
      return "The license token header is malformed";
    case LicenseTokenInvalidReason.INVALID_PAYLOAD:
      return "The license token payload is malformed";
    case LicenseTokenInvalidReason.INVALID_ISSUER:
      return "The license token issuer is not recognized";
    case LicenseTokenInvalidReason.INVALID_AUDIENCE:
      return "The license does not grant access to this resource";
    case LicenseTokenInvalidReason.SERVER_ERROR:
      return "The server encountered an error validating the license";
    default:
      return "License token missing, expired, revoked, or malformed";
  }
}

export type VerifyLicenseTokenParams = {
  licenseToken: string;
  requestUrl: string;
  supertabBaseUrl: string;
  debug: boolean;
};

export async function verifyLicenseToken({
  licenseToken,
  requestUrl,
  supertabBaseUrl,
  debug,
}: VerifyLicenseTokenParams): Promise<LicenseTokenVerificationResult> {
  const { decodeProtectedHeader } = await loadDecodeProtectedHeader();
  const { decodeJwt } = await loadDecodeJwt();
  const { jwtVerify } = await loadJwtVerify();

  if (!licenseToken) {
    return {
      valid: false,
      reason: LicenseTokenInvalidReason.MISSING_TOKEN,
      error: reasonToErrorDescription(LicenseTokenInvalidReason.MISSING_TOKEN),
    };
  }

  let header: JWTHeaderParameters;
  try {
    header = decodeProtectedHeader(licenseToken) as JWTHeaderParameters;
  } catch (error) {
    if (debug) {
      console.error("Invalid license JWT header:", error);
    }
    return {
      valid: false,
      reason: LicenseTokenInvalidReason.INVALID_HEADER,
      error: reasonToErrorDescription(LicenseTokenInvalidReason.INVALID_HEADER),
    };
  }

  if (header.alg !== "ES256") {
    if (debug) {
      console.error("Unsupported license JWT alg:", header.alg);
    }
    return {
      valid: false,
      reason: LicenseTokenInvalidReason.INVALID_ALG,
      error: reasonToErrorDescription(LicenseTokenInvalidReason.INVALID_ALG),
    };
  }

  let payload: LicenseJWTPayload;
  try {
    payload = decodeJwt(licenseToken) as LicenseJWTPayload;
  } catch (error) {
    if (debug) {
      console.error("Invalid license JWT payload:", error);
    }
    return {
      valid: false,
      reason: LicenseTokenInvalidReason.INVALID_PAYLOAD,
      error: reasonToErrorDescription(LicenseTokenInvalidReason.INVALID_PAYLOAD),
    };
  }

  const licenseId: string | undefined = payload.license_id;

  // The payload is unverified here, so `iss` may be any JSON type.
  const issuer: string | undefined = typeof payload.iss === "string" ? payload.iss : undefined;
  const normalizedIssuer = issuer ? stripTrailingSlash(issuer) : undefined;
  const normalizedBaseUrl = stripTrailingSlash(supertabBaseUrl);

  if (!normalizedIssuer || !normalizedIssuer.startsWith(normalizedBaseUrl)) {
    if (debug) {
      console.error("License JWT issuer is missing or malformed:", payload.iss);
    }
    return {
      valid: false,
      reason: LicenseTokenInvalidReason.INVALID_ISSUER,
      error: reasonToErrorDescription(LicenseTokenInvalidReason.INVALID_ISSUER),
      licenseId,
    };
  }

  const audienceValues = Array.isArray(payload.aud)
    ? payload.aud.filter((entry): entry is string => typeof entry === "string")
    : typeof payload.aud === "string"
    ? [payload.aud]
    : [];

  const matchesRequestUrl = audienceValues.some((value) => audienceCoversUrl(value, requestUrl));

  if (!matchesRequestUrl) {
    if (debug) {
      console.error(
        "License JWT audience does not match request URL:",
        payload.aud
      );
    }
    return {
      valid: false,
      reason: LicenseTokenInvalidReason.INVALID_AUDIENCE,
      error: reasonToErrorDescription(LicenseTokenInvalidReason.INVALID_AUDIENCE),
      licenseId,
    };
  }

  const verify = async (): Promise<LicenseTokenVerificationResult> => {
    let jwks;
    try {
      jwks = await fetchPlatformJwks(supertabBaseUrl, debug);
    } catch (error) {
      if (debug) {
        console.error("Failed to fetch platform JWKS:", error);
      }
      return {
        valid: false,
        reason: LicenseTokenInvalidReason.SERVER_ERROR,
        error: reasonToErrorDescription(LicenseTokenInvalidReason.SERVER_ERROR),
        licenseId,
      };
    }

    try {
      const getKey = async (jwtHeader: JWTHeaderParameters) => {
        const jwk = jwks.keys.find((key) => key.kid === jwtHeader.kid);
        if (!jwk) {
          throw new JwksKeyNotFoundError(jwtHeader.kid);
        }
        return jwk;
      };

      const result = await jwtVerify(licenseToken, getKey, {
        issuer,
        algorithms: [header.alg],
        clockTolerance: "1m",
      });

      return {
        valid: true,
        licenseId,
        payload: result.payload,
      };
    } catch (error) {
      if (debug) {
        console.error("License JWT verification failed:", error);
      }

      if (error instanceof JwksKeyNotFoundError) {
        throw error;
      }

      if (error instanceof Error && error.message?.includes("exp")) {
        return {
          valid: false,
          reason: LicenseTokenInvalidReason.EXPIRED,
          error: reasonToErrorDescription(LicenseTokenInvalidReason.EXPIRED),
          licenseId,
        };
      }

      return {
        valid: false,
        reason: LicenseTokenInvalidReason.SIGNATURE_VERIFICATION_FAILED,
        error: reasonToErrorDescription(LicenseTokenInvalidReason.SIGNATURE_VERIFICATION_FAILED),
        licenseId,
      };
    }
  };

  try {
    return await verify();
  } catch (error) {
    if (error instanceof JwksKeyNotFoundError) {
      if (debug) {
        console.debug("Key not found in cached JWKS, clearing cache and retrying...");
      }
      clearJwksCache();
      try {
        return await verify();
      } catch (retryError) {
        if (retryError instanceof JwksKeyNotFoundError) {
          return {
            valid: false,
            reason: LicenseTokenInvalidReason.SIGNATURE_VERIFICATION_FAILED,
            error: reasonToErrorDescription(LicenseTokenInvalidReason.SIGNATURE_VERIFICATION_FAILED),
            licenseId,
          };
        }
        throw retryError;
      }
    }
    throw error;
  }
}

export function generateLicenseLink({
  requestUrl,
}: {
  requestUrl: string;
}): string {
  try {
    const baseURL = new URL(requestUrl);
    return `${baseURL.protocol}//${baseURL.host}/license.xml`;
  } catch (err) {
    console.error("[SupertabConnect] generateLicenseLink failed to parse URL:", err);
    return "/license.xml";
  }
}

/**
 * Build a HandlerResult that signals a missing token in soft enforcement mode.
 * Returns headers indicating a license is required without blocking the request.
 */
export function buildSignalResult(requestUrl: string): HandlerResult {
  const licenseLink = generateLicenseLink({ requestUrl });
  return {
    action: HandlerAction.ALLOW,
    headers: {
      Link: `<${licenseLink}>; rel="license"; type="application/rsl+xml"`,
      "X-RSL-Status": "token_required",
      "X-RSL-Reason": "missing",
    },
  };
}

function reasonToRslError(reason: LicenseTokenInvalidReason | string): { rslError: string; status: number } {
  switch (reason) {
    case LicenseTokenInvalidReason.MISSING_TOKEN:
    case LicenseTokenInvalidReason.INVALID_ALG:
      return { rslError: "invalid_request", status: 401 };
    case LicenseTokenInvalidReason.EXPIRED:
    case LicenseTokenInvalidReason.SIGNATURE_VERIFICATION_FAILED:
    case LicenseTokenInvalidReason.INVALID_HEADER:
    case LicenseTokenInvalidReason.INVALID_PAYLOAD:
    case LicenseTokenInvalidReason.INVALID_ISSUER:
      return { rslError: "invalid_token", status: 401 };
    case LicenseTokenInvalidReason.INVALID_AUDIENCE:
      return { rslError: "insufficient_scope", status: 403 };
    case LicenseTokenInvalidReason.SERVER_ERROR:
      return { rslError: "server_error", status: 503 };
    default:
      return { rslError: "invalid_token", status: 401 };
  }
}

/**
 * Sanitize a string for safe use in an HTTP header quoted-string (RFC 7230).
 * Strips CR/LF to prevent header injection and escapes backslashes and quotes.
 */
function sanitizeHeaderValue(value: string): string {
  return value
    .replace(/[\r\n]/g, "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"');
}

export function buildBlockResult({
  reason,
  error,
  requestUrl,
}: {
  reason: LicenseTokenInvalidReason | string;
  error: string;
  requestUrl: string;
}): HandlerResult {
  const { rslError, status } = reasonToRslError(reason);
  const errorDescription = sanitizeHeaderValue(error);
  const licenseLink = generateLicenseLink({ requestUrl });

  return {
    action: HandlerAction.BLOCK,
    status,
    body: `Access to this resource requires a valid license token. Error: ${rslError} - ${error}`,
    headers: {
      "Content-Type": "text/plain; charset=UTF-8",
      "WWW-Authenticate": `License error="${rslError}", error_description="${errorDescription}"`,
      Link: `<${licenseLink}>; rel="license"; type="application/rsl+xml"`,
    },
  };
}

function buildFetchOptions(): FetchOptions {
  return withFastlyBackend({ method: "GET", headers: { "User-Agent": SDK_USER_AGENT } });
}

export async function hostRSLicenseXML(
  supertabBaseUrl: string,
  merchantSystemUrn: string
): Promise<Response> {
  const licenseUrl = `${supertabBaseUrl}/merchants/systems/${merchantSystemUrn}/license.xml`;
  // On Fastly an unknown backend name throws at fetch rather than returning a response, and it
  // is the likeliest thing to be misconfigured — so the name goes in the body, not just the log.
  // Off Fastly the clause is empty: the body still names the failure, just not a backend.
  const backend = connectBackend();
  const via = backend ? ` via Fastly backend "${backend}"` : "";

  try {
    const response = await fetch(licenseUrl, buildFetchOptions());

    if (!response.ok) {
      // Unlogged, a 401 from a bad API key is indistinguishable from a missing license.
      console.error(`[SupertabConnect] hostRSLicenseXML: ${licenseUrl} returned ${response.status}`);
      return new Response("License not found", { status: 404 });
    }

    const licenseXml = await response.text();

    return new Response(licenseXml, {
      status: 200,
      headers: new Headers({ "Content-Type": "application/rsl+xml" }),
    });
  } catch (err) {
    console.error(`[SupertabConnect] hostRSLicenseXML: could not fetch ${licenseUrl}${via}:`, err);
    return new Response(`Bad Gateway: Supertab Connect API unreachable${via}.`, { status: 502 });
  }
}

export type VerifyAndRecordEventParams = {
  token: string;
  url: string;
  userAgent: string;
  supertabBaseUrl: string;
  debug: boolean;
  apiKey: string;
  ctx?: ExecutionContext;
  requestHeaders?: Record<string, string>;
};

/**
 * Verify a license token and record the resulting event, valid or not.
 * @param params Verification and event-recording inputs.
 * @param params.token The license token to verify.
 * @param params.url The resource URL being accessed; also the audience the token must match.
 * @param params.userAgent Client user agent, stamped onto the event.
 * @param params.supertabBaseUrl Supertab Connect API base URL for verification and recording.
 * @param params.debug Enable debug logging.
 * @param params.apiKey Merchant API key used to record the event.
 * @param params.ctx Execution context, when the runtime has one. Its `waitUntil` defers the
 *   event recording off the request path; its `signal` aborts it at a background-work
 *   deadline. Without it the recording is awaited inline.
 * @param params.requestHeaders Request headers to fold into the event properties.
 * @returns A promise resolving to the verification result (validity, reason, license id).
 */
export async function verifyAndRecordEvent(
  params: VerifyAndRecordEventParams
): Promise<LicenseTokenVerificationResult> {
  const verification = await verifyLicenseToken({
    licenseToken: params.token,
    requestUrl: params.url,
    supertabBaseUrl: params.supertabBaseUrl,
    debug: params.debug,
  });

  const eventPromise = recordEvent({
    apiKey: params.apiKey,
    baseUrl: params.supertabBaseUrl,
    eventName: verification.valid ? "license_used" : verification.reason,
    properties: {
      page_url: params.url,
      user_agent: params.userAgent,
      sdk_user_agent: SDK_USER_AGENT,
      verification_status: verification.valid ? "valid" : "invalid",
      verification_reason: verification.valid ? "success" : verification.reason,
      ...toEventProperties(params.requestHeaders ?? {}),
    },
    licenseId: verification.licenseId,
    debug: params.debug,
    signal: params.ctx?.signal,
  });
  if (params.ctx?.waitUntil) {
    params.ctx.waitUntil(eventPromise);
  } else {
    await eventPromise;
  }

  return verification;
}
