# redeem-code — Provisum redeem codes

A Provisum redeem code (`PV-XXXX-XXXX-XXXX`) turns on Provisum Full for a month, a year or for life.
The app sends **only the code** (and, in App Store builds, the same App Attest proof the Wallet request
carries), only when the person taps Redeem. This function checks the code, uses it once, and answers
with an entitlement token signed with Ed25519. The app checks the token offline with the public key it
ships with and keeps it in the person's iCloud Keychain, so access keeps working with no server, and
there is no account.

> **App Review guideline 3.1.1.** Apps may not use their own mechanisms (such as license keys) to unlock
> functionality outside in-app purchase. Apple's own offer codes (App Store Connect › Subscriptions ›
> Offer Codes, and offer codes for the Lifetime in-app purchase if App Store Connect offers them) are the
> store-compliant way to give a free month, year or lifetime. These custom codes are for gifts, partners,
> press and support, at the owner's risk, and may be flagged in review. The app's constant
> `RedeemConfig.customCodesEnabled = false` turns them off for a submission without code changes
> elsewhere; `REDEEM_ENABLED=off` here turns the service off.

## Where it runs

In the **Wallet Signing Service** project, `dtbmnrtuhappvxuldxsf` (Ireland, eu-west-1), beside
`wallet-pass`: the app's address is `https://dtbmnrtuhappvxuldxsf.supabase.co/functions/v1/redeem-code`
(`RedeemEndpoint.production`). It shares that project's App Attest key table (`0072`) and challenge key
(`WALLET_IP_SALT`), which is why it lives there.

> **WARNING.** This repository's own link (`supabase/.temp/project-ref`) points at a DIFFERENT project,
> the workspace (`vtbvhhilucxroqoaohjb`). Never rely on the linked project and never run
> `supabase db push` for this: it would push the whole workspace schema into the wallet project (and
> pushing to the workspace creates these tables there, empty and unused). Pass
> `--project-ref dtbmnrtuhappvxuldxsf` to every command below.

## Files

| File | What it is |
|---|---|
| `functions/redeem-code/index.ts` | Wiring: secrets, the database, the signer |
| `functions/_shared/redeem-code-flow.ts` | Every decision: limits, App Attest, outcomes, answers |
| `functions/_shared/redeem-code.ts` | The code format and check character (a port of the app's `RedeemCode.swift`), the HMACs, the token |
| `migrations/0074_redeem_codes.sql` | Tables, `redeem_code_atomic` and the limit functions, cleanup jobs |
| `tests/34-redeem-codes.sql` | The SQL, proved (single use, three uses, expiry, valid-from, off, unknown, grants, RLS) |
| `functions/_shared/redeem-code*.test.js` | `npm test`: the shared vectors, every typo caught, the token, the flow's order |

## Answers

`POST` with `{"code":"PV-XXXX-XXXX-XXXX"}`:

| Status | Body | When |
|---|---|---|
| 200 | `{"ok":true,"token":"…"}` | Redeemed (or the same caller asking again within 15 minutes for a code it just used up) |
| 400 | `{"ok":false,"error":"invalid"}` | Not a code, or its check character is wrong (never reaches the database) |
| 404 | `{"ok":false,"error":"not-found"}` | Unknown, expired, turned off or not valid yet: one answer for all |
| 409 | `{"ok":false,"error":"used"}` | Every redemption of the code is taken |
| 429 | `{"ok":false,"error":"rate-limited"}` | The caller's hourly limit, a wrong-guess block, or the global ceiling |
| 503 | `{"ok":false,"error":"unavailable"}` | `REDEEM_ENABLED=off` |
| 403 | `forbidden` / `attest-required` / `attest-unknown-key` / `attest-invalid` | A browser (Origin header); App Attest when required |

Token: `base64url(payload) "." base64url(Ed25519 signature)`, payload
`{"v":1,"id":"<the code's uuid>","plan":"month|year|lifetime","iat":<seconds>,"days":<n, 0 for lifetime>}`.
The id is the code's, so one code redeemed twice on one Apple Account counts once. The app adds codes up:
each one's days start when the one before ran out.

Limits: 30 attempts an hour per IP (an IPv6 /64; a venue's Wi-Fi is one IPv4), 60 per /56, 120 per /48; five unknown codes in an hour
block that address (IPv4 or IPv6 /64, never a whole /56 or /48) for an hour; 3,000 lookups an hour in all, at most 1,000 of them without App Attest
proof. A code is 11 random base32 characters (2^55); guessing one is not a practical attack, the limits
keep it that way and keep the database quiet.

## Deploy (in this order)

1. **Secrets** (files made on the owner's Mac; never in a repository, never in a log):

   ```sh
   mkdir -p ~/.pv-secrets && chmod 700 ~/.pv-secrets
   OSSL=/opt/homebrew/opt/openssl@3/bin/openssl     # macOS's LibreSSL can't make Ed25519 keys
   (umask 077
    $OSSL genpkey -algorithm ed25519 -outform DER -out ~/.pv-secrets/redeem-signing-key.der
    $OSSL base64 -A -in ~/.pv-secrets/redeem-signing-key.der > ~/.pv-secrets/redeem-signing-key.pkcs8.b64
    $OSSL pkey -inform DER -in ~/.pv-secrets/redeem-signing-key.der -pubout -outform DER > ~/.pv-secrets/redeem-signing-public.spki.der
    tail -c 32 ~/.pv-secrets/redeem-signing-public.spki.der | $OSSL base64 -A > ~/.pv-secrets/redeem-signing-public.raw.b64
    $OSSL rand -hex 32 > ~/.pv-secrets/redeem-pepper)
   chmod 600 ~/.pv-secrets/*
   ```

   These files already exist (made 15 Oct 2026): `redeem-signing-key.der` and `redeem-signing-key.pkcs8.b64`
   (the private key), `redeem-signing-public.spki.der` and `redeem-signing-public.raw.b64` (the public key,
   which is `RedeemConfig.publicKeyBase64` in the app), and `redeem-pepper`. Making them again means a new
   public key in the app (tokens signed with the old key stop counting) and, for the pepper, that every
   code minted before stops working. Keep a copy of both in the password manager.

2. **Database:** in the SQL Editor of `dtbmnrtuhappvxuldxsf` (not the workspace), paste and run
   `supabase/migrations/0074_redeem_codes.sql` (pg_cron is already on there for the Wallet jobs). Then paste
   `supabase/tests/34-redeem-codes.sql` and run it: every row must say `PASS` (it rolls back).

3. **Secrets on the project:**

   ```sh
   supabase secrets set --project-ref dtbmnrtuhappvxuldxsf \
     REDEEM_SIGNING_KEY="$(cat ~/.pv-secrets/redeem-signing-key.pkcs8.b64)" \
     REDEEM_CODE_PEPPER="$(cat ~/.pv-secrets/redeem-pepper)"
   supabase secrets list --project-ref dtbmnrtuhappvxuldxsf
   ```

   Optional: `REDEEM_ENABLED=off` (the whole feature off), `REDEEM_REQUIRE_ATTEST=on` (only once real
   devices show `redeem-code: attestation ok` in the logs, as for the Wallet). The function also reads
   the Wallet's `WALLET_IP_SALT`, `PASS_TEAM_ID`, `WALLET_ATTEST_APP_ID` and
   `WALLET_ATTEST_ALLOW_DEVELOPMENT` from the same project; it never changes them.

4. **Function:**

   ```sh
   supabase functions deploy redeem-code --project-ref dtbmnrtuhappvxuldxsf --no-verify-jwt
   ```

   `--no-verify-jwt` is required: the app sends no Supabase key. Add `--use-api` when Docker isn't running.
   It has no npm dependency (`deno.json` pins nothing because nothing is imported).

5. **Check it** (no code needed):

   ```sh
   curl -s -X POST https://dtbmnrtuhappvxuldxsf.supabase.co/functions/v1/redeem-code \
     -H 'Content-Type: application/json' -d '{"code":"PV-0000-0000-0001"}'
   # {"ok":false,"error":"invalid"}   (its check character is wrong, so it never reaches the database)
   ```

   Then mint one code for yourself (below), redeem it in a TestFlight build, and see Settings › Your plan
   say "Full, from a code, until …".

## Minting codes

On the owner's Mac, in the app repository (`Tools/redeem/README.md` has every option):

```sh
swiftc Tools/redeem/mint_codes.swift Provisum/Features/Redeem/RedeemCode.swift -o /tmp/mint
/tmp/mint --plan year --count 25 --max 1 --expires 2027-12-31 --batch press-oct --note "October press" > ~/press-oct.csv
```

The CSV on stdout is the only place the codes exist in plaintext: send them, then delete it. The tool
writes `redeem-codes-press-oct-<time>.sql` (hashes only): paste it into the SQL Editor of
`dtbmnrtuhappvxuldxsf` and run it once. The pepper comes from `~/.pv-secrets/redeem-pepper`, never from the
command line; the tool refuses a pepper file others can read.

## Turning codes off

```sql
-- One batch:
update public.redeem_codes set disabled = true where batch = 'press-oct';
-- One code: /tmp/mint --hash-stdin prints this line for each code typed in (stdin, not argv):
update public.redeem_codes set disabled = true where code_hash = '\x…'::bytea;
-- End a batch early:
update public.redeem_codes set expires_at = now() where batch = 'press-oct';
-- How a batch is doing:
select batch, plan, count(*) as codes, sum(redeemed_count) as redeemed
  from public.redeem_codes group by batch, plan order by batch;
```

A code turned off answers `not-found`. Tokens already given keep working: the app checks them offline,
and nothing can take them back (that is the point: no server needed afterwards).

**The whole feature off:** `supabase secrets set REDEEM_ENABLED=off --project-ref dtbmnrtuhappvxuldxsf`
(every request answers 503; the app says redeeming isn't available right now). Undo:
`supabase secrets unset REDEEM_ENABLED --project-ref dtbmnrtuhappvxuldxsf`. For an App Review submission,
set `RedeemConfig.customCodesEnabled = false` in the app as well (it hides the code field).

## Privacy facts (for the notice)

- **Sent:** the code, when the person taps Redeem; in App Store builds also the App Attest proof (key id,
  challenge, assertion) the Wallet request carries. Nothing from a binder, no device name, no account.
- **Stored:** per code, its HMAC (never the code), plan, days, uses and validity. Per redemption, the time
  and an HMAC of the caller's IP (or IPv6 /64) under a key derived from the pepper; that hash is cleared
  after 30 days by the daily `redeem-code-ip-hash-cleanup` job, the row stays as the code's count.
  For the limits: caller hashes per attempt and per unknown code, deleted after a day
  (`redeem-code-limits-cleanup`, hourly), and a bare timestamp per lookup, deleted after an hour
  (`redeem-code-lookups-cleanup`). With App Attest, the key's counter and last-used day in the Wallet's
  key table move.
- **Logged:** which step answered (`redeem-code: ok`, `unknown`, `attestation absent`), never a code, a
  hash, a token or an IP. Supabase's own request logs keep the IP and time of each request for the plan's
  log retention, as for the Wallet.
- **Returned and stored on the device:** the token, in the person's iCloud Keychain.
