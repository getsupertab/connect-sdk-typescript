import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { EnforcementMode, SupertabConnect } from "../src/index";
import * as jwks from "../src/jwks";
import { verifyLicenseToken } from "../src/license";
import { LicenseTokenInvalidReason } from "../src/types";

const ISSUER = "https://api-connect.supertab.co";
const SITE = "https://example.com";

let platformKey: CryptoKey;
let unknownKey: CryptoKey;
let platformJwk: Record<string, unknown>;

beforeAll(async () => {
  const platform = await generateKeyPair("ES256");
  platformKey = platform.privateKey as CryptoKey;
  platformJwk = { ...(await exportJWK(platform.publicKey)), kid: "platform", alg: "ES256" };
  unknownKey = (await generateKeyPair("ES256")).privateKey as CryptoKey;
});

type TokenOptions = { aud?: unknown; iss?: unknown; licenseId?: unknown; kid?: unknown; key?: CryptoKey };

function mint({
  aud = SITE,
  iss = ISSUER,
  licenseId = "lic",
  kid = "platform",
  key = platformKey,
}: TokenOptions = {}): Promise<string> {
  return new SignJWT({ aud, iss, license_id: licenseId } as never)
    .setProtectedHeader({ alg: "ES256", ...(kid ? { kid } : {}) } as never)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(key);
}

function verify(licenseToken: string, requestUrl = `${SITE}/article`) {
  return verifyLicenseToken({ licenseToken, requestUrl, supertabBaseUrl: ISSUER, debug: false });
}

let jwksSpy: ReturnType<typeof vi.spyOn>;
let originHits: number;

beforeEach(() => {
  SupertabConnect.resetInstance();
  originHits = 0;
  jwksSpy = vi.spyOn(jwks, "fetchPlatformJwks").mockResolvedValue({ keys: [platformJwk] } as never);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    // Only the forwarded viewer request is passed as a Request; SDK calls pass a string.
    if (input instanceof Request) originHits += 1;
    return new Response("ok", { status: 200 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  SupertabConnect.resetInstance();
});

const REFUSED: { name: string; token: () => Promise<string> }[] = [
  { name: "a key that does not exist", token: () => mint({ kid: "made-up", key: unknownKey }) },
  { name: "no key id", token: () => mint({ kid: "", key: unknownKey }) },
  { name: "the platform's key id but another key", token: () => mint({ key: unknownKey }) },
  { name: "an issuer that is not a string", token: () => mint({ iss: 123, key: unknownKey }) },
  { name: "a key id that is an object", token: () => mint({ kid: { toString: 1 }, key: unknownKey }) },
  { name: "a license id that is an object", token: () => mint({ licenseId: { toString: 1 }, key: unknownKey }) },
];

describe("tokens Connect did not sign, in enforce mode", () => {
  const options = { enforcement: EnforcementMode.ENFORCE };

  for (const { name, token } of REFUSED) {
    it(`Cloudflare refuses ${name}`, async () => {
      const request = new Request(`${SITE}/article`, { headers: { authorization: `License ${await token()}` } });
      const response = await SupertabConnect.cloudflareHandleRequests(
        request,
        { MERCHANT_API_KEY: "stc_live_key" } as never,
        { waitUntil: () => {} },
        options
      );

      expect(response.status).toBe(401);
      expect(originHits).toBe(0);
    });

    it(`Fastly refuses ${name}`, async () => {
      const request = new Request(`${SITE}/article`, { headers: { authorization: `License ${await token()}` } });
      const response = await SupertabConnect.fastlyHandleRequests(
        { request, client: { address: "203.0.113.9", geo: null, tlsJA3MD5: null }, waitUntil: () => {} },
        "stc_live_key",
        "origin",
        options
      );

      expect(response.status).toBe(401);
      expect(originHits).toBe(0);
    });

    it(`CloudFront refuses ${name}`, async () => {
      const request = {
        uri: "/article",
        method: "GET",
        querystring: "",
        clientIp: "203.0.113.9",
        headers: {
          host: [{ key: "Host", value: "example.com" }],
          authorization: [{ key: "Authorization", value: `License ${await token()}` }],
        },
      };
      const event = { Records: [{ cf: { config: { requestId: "req-1", eventType: "viewer-request" }, request } }] };
      const result: any = await SupertabConnect.cloudfrontHandleRequests(event as never, {
        apiKey: "stc_live_key",
        ...options,
      });

      expect(result.status).toBe("401");
    });
  }
});

describe("platform key lookup", () => {
  it("accepts a token signed with a rotated key once the keys are refreshed", async () => {
    jwksSpy.mockResolvedValueOnce({ keys: [] } as never);

    const result = await verify(await mint());

    expect(result.valid).toBe(true);
    expect(jwksSpy).toHaveBeenCalledTimes(2);
  });

  it("reports an unknown key as a bad signature and keeps the license id", async () => {
    const result = await verify(await mint({ kid: "made-up", key: unknownKey }));

    expect(result).toMatchObject({
      valid: false,
      reason: LicenseTokenInvalidReason.SIGNATURE_VERIFICATION_FAILED,
      licenseId: "lic",
    });
  });

  it("reports a server error when the refresh fails", async () => {
    jwksSpy.mockResolvedValueOnce({ keys: [] } as never).mockRejectedValueOnce(new Error("down"));

    const result = await verify(await mint());

    expect(result).toMatchObject({ valid: false, reason: LicenseTokenInvalidReason.SERVER_ERROR });
  });
});

describe("audience", () => {
  const covers: [aud: unknown, url: string][] = [
    // Whole site, which is what Connect issues.
    [SITE, SITE],
    [SITE, `${SITE}/`],
    [SITE, `${SITE}/a/b?q=1#x`],
    [`${SITE}/`, `${SITE}/a`],
    [SITE, "https://EXAMPLE.com/a"],
    [SITE, `${SITE}:443/a`],
    ["https://example.com:443", `${SITE}/a`],
    ["http://localhost:8787", "http://localhost:8787/a"],
    // Part of a site.
    [`${SITE}/news`, `${SITE}/news`],
    [`${SITE}/news`, `${SITE}/news/`],
    [`${SITE}/news/`, `${SITE}/news`],
    [`${SITE}/news`, `${SITE}/news?page=2`],
    [`${SITE}/news`, `${SITE}/news/today`],
    [["https://other.example", SITE], `${SITE}/a`],
  ];
  const rejects: [aud: unknown, url: string][] = [
    // Another site that starts the same.
    ["https://example.co", `${SITE}/a`],
    [SITE, "https://example.community/a"],
    [SITE, "https://example.com.evil.test/a"],
    [SITE, "https://example.com@evil.test/a"],
    [SITE, "https://www.example.com/a"],
    [SITE, "http://example.com/a"],
    [SITE, `${SITE}:8443/a`],
    ["http://localhost:87", "http://localhost:8787/a"],
    // Another path.
    [`${SITE}/news`, `${SITE}/newsletter`],
    [`${SITE}/news`, `${SITE}/News`],
    [`${SITE}/news`, `${SITE}/`],
    [`${SITE}/news`, `${SITE}/news/../premium`],
    [`${SITE}/news`, `${SITE}/news/%2e%2e/premium`],
    // Not a usable address.
    ["", `${SITE}/a`],
    ["/", `${SITE}/a`],
    ["example.com", `${SITE}/a`],
    ["mailto:a", "mailto:a"],
    [SITE, "not a url"],
    [123, `${SITE}/a`],
    [[], `${SITE}/a`],
    [["https://example.co", 123], `${SITE}/a`],
  ];

  for (const [aud, url] of covers) {
    it(`${JSON.stringify(aud)} covers ${url}`, async () => {
      expect(await verify(await mint({ aud }), url)).toMatchObject({ valid: true });
    });
  }

  for (const [aud, url] of rejects) {
    it(`${JSON.stringify(aud)} does not cover ${url}`, async () => {
      expect(await verify(await mint({ aud }), url)).toMatchObject({
        valid: false,
        reason: LicenseTokenInvalidReason.INVALID_AUDIENCE,
      });
    });
  }
});
