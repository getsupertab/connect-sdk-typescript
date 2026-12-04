// MVP demo: the partner buyer buys a Connect license token with the Supertab buyer kit instead of
// authenticating with client credentials.
//
//   CONNECT_BASE_URL=https://api-connect.supertab.co RESOURCE_URL=https://friend.example/article \
//   npx tsx demos/mpp-purchase/buy-token.mts
//
// On a real station that is all: the kit's `supertab-mpp` on PATH, its API key and card with an
// allowance already onboarded. `run-local.sh` runs the same file against a local, no-money stack.
import { SupertabConnect } from "../../src/index";

const resourceUrl = process.env.RESOURCE_URL!;
SupertabConnect.setBaseUrl(process.env.CONNECT_BASE_URL ?? "https://api-connect.supertab.co");

const token = await SupertabConnect.purchaseLicenseToken({
  resourceUrl,
  buyerId: "supertab-mpp-partner-buyer",
  cliPath: process.env.SUPERTAB_MPP_CLI, // default: `supertab-mpp` on PATH (the installed kit)
});
console.log("token claims:", JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()));

const again = await SupertabConnect.purchaseLicenseToken({
  resourceUrl: new URL("/another-page", resourceUrl).toString(),
  buyerId: "supertab-mpp-partner-buyer",
  cliPath: process.env.SUPERTAB_MPP_CLI,
});
console.log("second call (same origin) reused the token, no new charge:", again === token);

// Publisher side: the check the CDN integrations run on `Authorization: License <token>`.
console.log("publisher-side verify:", await SupertabConnect.verify({ token, resourceUrl }));
