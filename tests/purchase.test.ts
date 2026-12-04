import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { clearPurchasedLicenseTokens, purchaseLicenseToken } from "../src/purchase";

// Stand-in for the kit's `supertab-mpp fetch <url>`: GET, on 402 retry with a payment credential,
// print the body on stdout.
const FAKE_KIT = `#!/usr/bin/env node
const url = process.argv[3];
(async () => {
  const first = await fetch(url);
  if (first.status !== 402) throw new Error("expected a challenge, got " + first.status);
  const paid = await fetch(url, { headers: { Authorization: "Payment cred", "Idempotency-Key": "idem-1" } });
  process.stdout.write(await paid.text());
})();
`;

type Seen = { headers: IncomingMessage["headers"]; body: string };
let connect: Server;
let base: string;
let seen: Seen[];
let cliPath: string;

beforeEach(async () => {
  clearPurchasedLicenseTokens();
  seen = [];
  // Stand-in for Connect's POST /token: challenge without a credential, token with one.
  connect = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      seen.push({ headers: req.headers, body });
      if (!req.headers.authorization) {
        res.writeHead(402, { "WWW-Authenticate": 'Payment method="card", intent="charge"' }).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json", "Payment-Receipt": "rcpt" });
      res.end(JSON.stringify({ access_token: "tok-1", expires_in: 900, token_type: "License" }));
    });
  });
  await new Promise<void>((resolve) => connect.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(connect.address() as { port: number }).port}`;

  const dir = mkdtempSync(join(tmpdir(), "fake-kit-"));
  cliPath = join(dir, "supertab-mpp");
  writeFileSync(cliPath, FAKE_KIT);
  chmodSync(cliPath, 0o755);
});

afterEach(() => new Promise<void>((resolve) => connect.close(() => resolve())));

it("buys a token through the kit, POSTing /token as the partner buyer", async () => {
  const token = await purchaseLicenseToken(
    { resourceUrl: "https://news.example.com/a", buyerId: "partner", cliPath },
    base
  );

  expect(token).toBe("tok-1");
  expect(seen).toHaveLength(2);
  for (const request of seen) {
    expect(request.headers["x-supertab-buyer"]).toBe("partner");
    expect(new URLSearchParams(request.body).get("resource")).toBe("https://news.example.com/a");
  }
  expect(seen[1].headers.authorization).toBe("Payment cred");
  expect(seen[1].headers["idempotency-key"]).toBe("idem-1");
});

it("reuses a bought token for the same origin instead of paying again", async () => {
  await purchaseLicenseToken({ resourceUrl: "https://news.example.com/a", buyerId: "partner", cliPath }, base);
  await purchaseLicenseToken({ resourceUrl: "https://news.example.com/b", buyerId: "partner", cliPath }, base);
  expect(seen).toHaveLength(2);
});
