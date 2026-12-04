// MVP, happy path only: our partner buyer pays for a license token with the Supertab buyer kit
// instead of authenticating with client credentials.
//
// The station has the kit installed and onboarded (API key + card with an allowance). The kit's
// `supertab-mpp fetch` runs the whole MPP payment, but it can only GET a URL: it cannot POST the
// token form or add the buyer header. So we open a one-request relay on 127.0.0.1 and point the
// kit at it. The relay POSTs `{base}/token` with the buyer header and passes the kit's payment
// headers (`Authorization: Payment …`, `Idempotency-Key`) and Connect's answers (the 402
// challenge, then the token) straight through. The kit's API key and card never reach the SDK.
//
// Node-only. The built-ins load lazily, so edge bundles that never call this are unaffected.

import { SDK_USER_AGENT } from "./version";

export const BUYER_HEADER = "X-Supertab-Buyer";

export type PurchaseLicenseTokenParams = {
  resourceUrl: string;
  /** The partner buyer's id, sent in `X-Supertab-Buyer`. Connect sells tokens only to that buyer. */
  buyerId: string;
  /** Path to the kit's `supertab-mpp`. Default: `supertab-mpp` on PATH. */
  cliPath?: string;
  debug?: boolean;
};

// Every purchase is a card charge, so a bought token is reused per origin until it nearly expires.
const purchased = new Map<string, { token: string; exp: number }>();

export async function purchaseLicenseToken(
  { resourceUrl, buyerId, cliPath = "supertab-mpp", debug }: PurchaseLicenseTokenParams,
  supertabBaseUrl: string
): Promise<string> {
  const cacheKey = `${supertabBaseUrl}:${buyerId}:${new URL(resourceUrl).origin}`;
  const now = Math.floor(Date.now() / 1000);
  const cached = purchased.get(cacheKey);
  if (cached && cached.exp > now + 30) return cached.token;

  // Specifiers built at runtime so edge bundlers (wrangler, Fastly) don't try to resolve them.
  const load = (name: string) => import(/* @vite-ignore */ `node:${name}`);
  const [{ createServer }, { execFile }, { promisify }] = (await Promise.all([
    load("http"),
    load("child_process"),
    load("util"),
  ])) as [typeof import("node:http"), typeof import("node:child_process"), typeof import("node:util")];

  const relay = createServer(async (req, res) => {
    const headers: Record<string, string> = {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      "User-Agent": SDK_USER_AGENT,
      [BUYER_HEADER]: buyerId,
    };
    for (const name of ["authorization", "idempotency-key"]) {
      const value = req.headers[name];
      if (typeof value === "string") headers[name] = value;
    }
    const upstream = await fetch(`${supertabBaseUrl}/token`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ grant_type: "client_credentials", resource: resourceUrl }).toString(),
    });
    // fetch already decoded the body, so its length/encoding headers no longer apply.
    const passThrough = [...upstream.headers].filter(
      ([name]) => !["content-length", "content-encoding", "transfer-encoding"].includes(name)
    );
    res.writeHead(upstream.status, Object.fromEntries(passThrough));
    res.end(Buffer.from(await upstream.arrayBuffer()));
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  const { port } = relay.address() as { port: number };

  try {
    // Without --output the kit prints the body (the token JSON) on stdout; its trace goes to stderr.
    const { stdout } = await promisify(execFile)(cliPath, ["fetch", `http://127.0.0.1:${port}/token`]);
    const { access_token, expires_in } = JSON.parse(stdout) as { access_token: string; expires_in: number };
    if (debug) console.debug(`Purchased a license token for ${resourceUrl} as ${buyerId}`);
    purchased.set(cacheKey, { token: access_token, exp: now + expires_in });
    return access_token;
  } finally {
    relay.close();
  }
}

/** Test seam: forget purchased tokens. */
export function clearPurchasedLicenseTokens(): void {
  purchased.clear();
}
