# Moving wallet-pass into its own Supabase project

## Why

Supabase Edge Function secrets belong to the whole project, not to one function. Today
`wallet-pass` runs in the workspace project (`vtbvhhilucxroqoaohjb`), so:

- the one public, unauthenticated function, which parses anonymous input and holds a card's health
  details in memory, runs in an environment that also holds `STRIPE_SECRET_KEY`, `MERCURY_API_KEY`,
  `MICROSOFT_CLIENT_SECRET`, `GITHUB_TOKEN`, the bank details, the workspace service role key and
  `SUPABASE_DB_URL`;
- every workspace function can read `PASS_KEY_PEM`, the private key that signs Provisum passes;
- the workspace database and its platform logs hold the Wallet quota rows.

A project of its own holds only the Wallet secrets and the three Wallet tables. Nothing else moves.

## Status (13 Oct 2026)

- Project `dtbmnrtuhappvxuldxsf` ("Wallet Signing Service"), database in **Ireland (eu-west-1)**, not
  Frankfurt: still in the EU; the app's privacy drafts name Ireland.
- Steps 2 and 4 are done: migrations 0070 to 0073 ran (tests/33-wallet-pass.sql: 36/36 PASS; RLS on with
  no policies, nothing executable by `anon`) and the function is deployed with `--no-verify-jwt`.
- Step 6 is done in the app (`WalletPassEndpoint.production`).
- Step 3 is done with a NEW Pass Type ID certificate (serial 1566BAAB…43B2): the project holds the six Wallet
  secrets and Supabase's own, nothing else.
- Step 5 passed: `/challenge` answers, a bad request is refused with its field, a browser Origin gets 403, and the
  fixture's sample person signs (200, `application/vnd.apple.pkpass`; the CMS signature verifies to Apple Root CA
  through WWDR G4 with the new certificate) and iOS's Add-pass sheet shows it.
- Left: step 7 after 1.2 ships (the workspace copy still signs with the OLD certificate for builds that call it;
  revoke that certificate only after it is deleted, and after checking what Apple says revocation does to passes
  already in Wallet).

## What the owner does

Run everything from the website repo root, on a branch that has migrations 0070 to 0073. Never
run `supabase db push` against the new project: it would create the whole workspace schema there.

1. **Create the project.** Dashboard → New project, in the Veyago organization. Name it
   `provisum-wallet`. Region **Frankfurt (eu-central-1)**, so the quota tables stay where the
   privacy notice says. Keep the database password in the password manager. Note the project ref
   (the 20 letters in its URL); `<ref>` below means that ref.
   - Use a paid plan. A free project pauses after a week without traffic, and a paused project
     answers no one.
   - Region of the function itself: Edge Functions run in the region closest to the caller unless
     a request pins one (`x-region`). Moving does not change that. Don't promise "processed in the
     EU" until the app pins the region (an app change, not in 1.2).

2. **Run the Wallet migrations, and only those.** Dashboard → Database → Extensions: turn on
   `pg_cron` if it is off. Then, in the SQL Editor of the NEW project, paste and run each file in
   order:
   - `supabase/migrations/0070_wallet_pass_quota.sql`
   - `supabase/migrations/0071_wallet_pass_signed_ceiling.sql`
   - `supabase/migrations/0072_wallet_pass_attest_keys.sql`
   - `supabase/migrations/0073_wallet_pass_quota_blocks.sql`

   Then paste `supabase/tests/33-wallet-pass.sql` and run it: every row must say `PASS` (it rolls
   back, nothing stays).

3. **Set the Wallet secrets on the new project only.**

   ```sh
   PROJECT_REF=<ref> tools/wallet-pass-secrets.sh ~/path/provisum-pass.p12 ~/Downloads/AppleWWDRCAG4.cer
   supabase secrets list --project-ref <ref>
   ```

   The list must show `PASS_TYPE_ID`, `PASS_TEAM_ID`, `PASS_CERT_PEM`, `PASS_KEY_PEM`,
   `PASS_WWDR_PEM`, `WALLET_IP_SALT` and Supabase's own `SUPABASE_*`, and nothing else. Copy no
   other secret. The script makes a new `WALLET_IP_SALT`; that is fine, the new project has no
   old hashes.
   - Better still, make a new Pass Type ID certificate for the new project (steps 2 to 4 of
     "One-time setup" in `supabase/README.md`) instead of reusing the `.p12`. The old private key
     has been readable by every workspace function. Before revoking the old certificate in the
     developer portal, check what Apple says revocation does to passes already in Wallet.

4. **Deploy.**

   ```sh
   supabase functions deploy wallet-pass --project-ref <ref> --no-verify-jwt
   ```

   Add `--use-api` when Docker isn't running. `--no-verify-jwt` is required: the app sends no
   Supabase key. `deno.json` and `deno.lock` beside `index.ts` pin node-forge, its only npm package.

5. **Check it from a terminal.** No card data is needed:

   ```sh
   curl -s -X POST https://<ref>.supabase.co/functions/v1/wallet-pass/challenge
   # {"ok":true,"challenge":"…"}
   curl -s -X POST https://<ref>.supabase.co/functions/v1/wallet-pass \
     -H 'Content-Type: application/json' -d '{"serial":"nope","name":"Test"}'
   # {"ok":false,…,"field":"serial"}
   curl -s -X POST https://<ref>.supabase.co/functions/v1/wallet-pass \
     -H 'Content-Type: application/json' \
     --data-binary @supabase/functions/_shared/wallet-pass-request.fixture.json -o sample.pkpass
   ```

   The last one signs the sample person in the fixture (not a real person). Drag `sample.pkpass`
   onto a Simulator: Wallet must open it. Delete the file afterwards.

6. **Point the app at it.** In the app repo, change the one constant
   `WalletPassEndpoint.production` in `Provisum/Features/Wallet/WalletPassClient.swift` to
   `https://<ref>.supabase.co/functions/v1/wallet-pass`. The challenge and attest addresses come
   from it. Update the host in `WalletPassClientTests.testTheDebugAddressOverrideAndTheDefault`.
   Then make the next build (1.2 if the move happens before it is submitted).

7. **Delete the old function, after 1.2 ships with the new address.** Every app build that still
   calls the workspace project breaks once it is gone. If 1.2 shipped with the old address, wait
   until an update with the new one has replaced it. Then:

   ```sh
   supabase functions delete wallet-pass --project-ref vtbvhhilucxroqoaohjb
   supabase secrets unset PASS_TYPE_ID PASS_TEAM_ID PASS_CERT_PEM PASS_KEY_PEM PASS_WWDR_PEM \
     WALLET_IP_SALT WALLET_REQUIRE_ATTEST WALLET_ATTEST_ALLOW_DEVELOPMENT WALLET_ATTEST_APP_ID \
     --project-ref vtbvhhilucxroqoaohjb
   ```

   And in the SQL Editor of the WORKSPACE project (not the new one):

   ```sql
   select cron.unschedule(jobid) from cron.job
    where jobname in ('wallet-pass-attempts-cleanup', 'wallet-pass-signings-cleanup',
                      'wallet-pass-attest-keys-cleanup');
   drop function if exists public.take_wallet_pass_quota(text, int, int);
   drop function if exists public.note_wallet_pass_attempt(text, int);
   drop function if exists public.take_wallet_pass_signing(int);
   drop function if exists public.register_wallet_pass_attest_key(text, text, text);
   drop function if exists public.wallet_pass_attest_key(text);
   drop function if exists public.advance_wallet_pass_attest_counter(text, bigint);
   drop function if exists public.take_wallet_pass_place(boolean, int, int);
   drop function if exists public.use_wallet_pass_attest_key(text, bigint, int);
   drop table if exists public.wallet_pass_attempts, public.wallet_pass_signings,
                        public.wallet_pass_attest_keys;
   ```

   This is deliberately not a migration: run by number, it would empty the new project too.

## App Attest, after the move (or before it, in the same order)

The function checks App Attest from the deploy that carries it, but refuses nothing until
`WALLET_REQUIRE_ATTEST` is on. In order:

1. Developer portal → Identifiers → `app.veyago.Provisum` → turn on **App Attest**; let Xcode
   refresh the profiles. Add the entitlement the comment in the app's `project.yml` describes.
2. Ship a build with it (TestFlight first). Such a build attests once per install and signs each
   Wallet request.
3. Watch the function's logs (Dashboard → Edge Functions → wallet-pass → Logs). Real devices
   should show `wallet-pass: attest ok` once and `wallet-pass: attestation ok` per pass, and no
   `attest refused`. `attestation absent` means a build that sends none. The logs never carry a key
   id, an IP or anything from a card.
4. Then: `supabase secrets set WALLET_REQUIRE_ATTEST=on --project-ref <ref>`. From now on a
   request without a valid assertion gets 403 and no pass. To undo: `supabase secrets unset
   WALLET_REQUIRE_ATTEST --project-ref <ref>`.

Moving the project empties the key table, so every install attests again on its next pass. The
app does that by itself: a `403 attest-unknown-key` makes it forget its key, attest a new one and
retry once.
