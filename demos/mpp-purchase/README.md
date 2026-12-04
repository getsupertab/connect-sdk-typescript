# MVP: the partner buyer buys Connect license tokens with the Supertab buyer kit

Happy path only. One buyer (a company we own), one friendly Connect merchant, one price. All of
them are hardcoded in the Connect backend (`backend/src/handlers/rsl_token.py`, branch
`mpp-token-mvp` of `supertab-connect`).

```ts
const token = await SupertabConnect.purchaseLicenseToken({ resourceUrl, buyerId: "supertab-mpp-partner-buyer" });
```

## Flow

```
SDK ─ starts a relay on 127.0.0.1, runs `supertab-mpp fetch http://127.0.0.1:<port>/token`
kit ─ GET relay ─▶ relay ─ POST {base}/token, X-Supertab-Buyer: <buyer>, resource=… ─▶ Connect
                                       Connect: buyer header matches → MPP lane, merchant must be the friendly one
                                       Server Enabler guard-and-record (no credential)
    ◀──────────── 402 WWW-Authenticate: Payment method="card" intent="charge" ◀──────────
kit ─ Client Enabler: charge credential for the onboarded card (allowance-checked)
kit ─ GET relay, Authorization: Payment … ─▶ relay ─ POST {base}/token (same) ─▶ Connect ─▶ SE charges
    ◀──────────── 200 {access_token, …, payment_id} + Payment-Receipt ◀────────────────
```

The relay exists because `supertab-mpp fetch` can only `GET` and cannot add headers. With
`--method/--data/--header` in the kit it would go away. The kit keeps the API key and the card;
the SDK never sees them.

## Run it locally (no money can move)

1. Client Enabler (mock minter, seeded `card_visa_demo`) and Server Enabler (fake PSP) from
   `supertab-agentic-payments`'s e2e stack, published on 18002 / 18006:

   ```sh
   cd ../supertab-agentic-payments
   docker compose -p mpp-connect-mvp --env-file .env.example \
     -f docker-compose.e2e.yml -f <this repo>/demos/mpp-purchase/enablers.override.yml \
     up --build -d --wait client-enabler server-enabler
   ```

2. Connect backend on 18000, own Postgres on 15432, seeded with the hardcoded buyer and merchant:
   `bash backend/scripts/mpp_token_mvp_local.sh` in `supertab-connect` (`… stop` to stop it).
3. `demos/mpp-purchase/run-local.sh` arms one approval on the fake PSP and runs `buy-token.mts`
   through `local-kit.sh`, a repo build of the same `supertab-mpp` pointed at the local Client
   Enabler with a throwaway `HOME`. The installed kit is pinned to its own Client Enabler.

On a real station: `CONNECT_BASE_URL=… RESOURCE_URL=… npx tsx demos/mpp-purchase/buy-token.mts`
uses the installed kit as-is.
