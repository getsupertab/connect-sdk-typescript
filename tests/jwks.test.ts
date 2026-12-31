import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { clearJwksCache } from "../src/jwks";
import { verifyLicenseToken } from "../src/license";

const ISSUER = "https://api-connect.supertab.co";
const SITE = "https://example.com";

beforeEach(() => clearJwksCache());
afterEach(() => {
  vi.restoreAllMocks();
  clearJwksCache();
});

it("verifies a token on a runtime that rejects a key with an undefined ext", async () => {
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "platform", alg: "ES256", use: "sig" };
  const licenseToken = await new SignJWT({ aud: SITE, iss: ISSUER })
    .setProtectedHeader({ alg: "ES256", kid: "platform" })
    .setExpirationTime("1h")
    .sign(privateKey);
  vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ keys: [jwk] }));
  // Older Fastly Compute runtimes do this.
  const importKey = crypto.subtle.importKey.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "importKey").mockImplementation((async (...args: Parameters<typeof importKey>) => {
    const key = args[1] as JsonWebKey;
    if ("ext" in key && key.ext === undefined) throw new DOMException("bad key", "DataError");
    return importKey(...args);
  }) as never);

  const result = await verifyLicenseToken({ licenseToken, requestUrl: SITE, supertabBaseUrl: ISSUER, debug: false });

  expect(result.valid).toBe(true);
});
