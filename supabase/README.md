# Supabase setup — Veyago Journal + Wallpapers

> **The workspace backend** (CRM, client projects, tickets, mail, agenda,
> integrations) lives in migrations `0021`–`0028` and is documented separately
> in [`docs/workspace-backend.md`](../docs/workspace-backend.md) — including how
> to connect Gmail and Google Calendar. Run `npm run check:db` to verify its RLS
> against the live database.

Supabase is the **content store and authoring backend**. It is the *only* surface that
talks to Supabase: the `/admin` pages (which are `noindex`). The **public website never
calls Supabase** — `tools/build.js` reads published rows with the public anon key and
renders static HTML into the repo, so `veyago.cloud` stays first-party and call-free.

> Security model: `supabase-js` runs in the browser with the public **anon key**. Row Level
> Security (`0001_init.sql`) is the real boundary — anyone may *read published rows*, only the
> single admin (the one row in `public.admins`) may *write*. No service-role key is ever used.

## One-time setup

1. **Create a project** at <https://supabase.com/dashboard>. Then open
   **Project Settings → API** and copy:
   - **Project URL** (e.g. `https://abcdxyz.supabase.co`)
   - **anon public** key (safe to expose — RLS gates everything)

2. **Run the schema.** Dashboard → **SQL Editor** → New query → paste the contents of
   [`migrations/0001_init.sql`](migrations/0001_init.sql) → **Run**. This creates the
   `admins` / `articles` / `wallpapers` tables, the `is_admin()` helper, all RLS policies,
   and the two public-read / admin-write Storage buckets (`article-media`, `wallpapers`).

3. **Create your admin user.** Dashboard → **Authentication → Users → Add user → Create new
   user**. Use a real email + a strong password. **Do not** build a public signup form — this
   is the only account. Recommended: enable MFA for it later (Authentication → Providers / your
   account).

4. **Bootstrap yourself as admin.** Click your new user to copy its **User UID**, then run in
   the SQL Editor:
   ```sql
   insert into public.admins (user_id, email)
   values ('PASTE-USER-UID-HERE', 'you@example.com');
   ```
   After this, the RLS policies let you write everything; nobody else can.

5. **Wire the credentials.**
   - **Admin (browser):** put the values in [`/admin/supabase-config.js`](../admin/supabase-config.js).
     The anon key is public-safe, but `/admin` is `noindex` and behind login anyway.
   - **Build (local):** create a `.env` in the repo root (git-ignored):
     ```
     SUPABASE_URL=https://abcdxyz.supabase.co
     SUPABASE_ANON_KEY=eyJ...your-anon-key...
     ```

## Publishing flow

1. Log into `/admin`, write an article (or upload a wallpaper) and **Publish** it (sets
   `status='published'`, `published_at=now()`).
2. Locally run the export and review the generated files:
   ```bash
   npm install            # one time — installs build devDependencies
   npm run build          # reads published rows → writes /journal, /wallpapers, /assets/wallpapers
   ```
   (Test the renderer without Supabase using the fixture: `node tools/build.js --fixture data/journal/sample-article.json`.)
3. Commit and push — GitHub Pages redeploys. (Auto-publish via a GitHub Action is a documented
   later option; v1 is a local build + push, matching the existing `node tools/build-essays.js`.)

## Auth notes
- The admin pages check for a Supabase session on load and redirect to the login screen if
  there is none. This is **UX only** — RLS is the actual security, so a session-less visitor
  reaching an admin URL still cannot read drafts or write anything.

## Get-a-quote form (website-enquiry)

The forms on `/websites/` and `/services/` post to the `website-enquiry` Edge
Function, which stores the lead in `public.website_enquiries`, emails us
through Resend and sends the visitor a fixed acknowledgement in their language
(English, Dutch or German, from the page's `lang`). The public site still makes
no third-party calls: the only request is to our own function, and if it fails
the page falls back to a pre-filled `mailto:`.

Deploy once, in this order:

```bash
supabase db push                                           # applies 0019 + 0020
supabase functions deploy website-enquiry --no-verify-jwt  # visitors have no session
supabase secrets set ENQUIRY_TO=hello@veyago.cloud ENQUIRY_IP_SALT="$(openssl rand -hex 24)"
```

Two secrets are mandatory and the function refuses every request (HTTP 500,
page shows the mailto fallback) until both are set:

- `ENQUIRY_IP_SALT` — an IP hashed with a salt that lives in this repository
  would be a reversible IP, which the migration promises we never store.
- `EMAIL_FROM` — shared with the other functions, but here it is required
  rather than defaulted: the acknowledgement lands in a stranger's inbox
  signed as Veyago, so Resend's test sender is never an acceptable fallback.

`RESEND_API_KEY` and `SITE_URL` are shared with the other functions and must
already be set. `ENQUIRY_ORIGINS` (comma-separated) overrides the allowed
origins, which default to the production domains; Vercel preview deployments
(`veyagocloud-*-ieglobal-pe.vercel.app`) and localhost are always allowed.

### What the form sends

Besides the fields 0019 introduced, the `/websites/` form sends `package`:
one of `launch`, `business`, `backoffice` or `unsure`, or empty. Empty and
missing become `NULL`; any other value is a 400 with `field: "package"`. The
`/services/` form does not send it.

### After the insert (0020_enquiry_ops.sql)

Everything after the lead is stored is best-effort — none of it can fail the
request, because the lead exists and the visitor has been promised a reply:

1. **We are emailed** (`ENQUIRY_TO`, reply-to set to the visitor), including the
   package line. Logged in `email_log` as kind `enquiry_notify`.
2. **The visitor is acknowledged** in en/nl/de: what happens next, the
   "New York hours (Mon–Fri, ET)" expectation, the packages/FAQ links (website)
   or the services page (project), and hello@veyago.cloud plus both phone
   numbers. Never echoes anything they typed except a letters-only first name.
   Logged as kind `enquiry_ack`.
3. **A follow-up task** is inserted into `public.tasks` with the service role:
   title `Reply to <name> - <website|project> enquiry`, priority `high`, details
   holding business, website, package, message, the reference id and a deep
   link to `/admin/leads?id=<id>`, due the next New York working day (Fri, Sat
   and Sun all land on Monday). Assigned to the first active owner, else the
   first active admin, else left unassigned. No email goes out for it —
   `notify-task` is only ever invoked from the admin UI, and the owner has just
   received the enquiry itself.

Both `email_log` rows carry the enquiry id in the new `reference` column, so
`/admin/leads` can flag a lead nobody was told about ("not notified", red) or a
visitor who got no confirmation ("no acknowledgement", grey).

### Retention

Enforced inside `submit_website_enquiry()` on every submission — no cron, no
extension, no job that can silently stop:

| What                          | When                  | Why                                 |
| ----------------------------- | --------------------- | ----------------------------------- |
| `ip_hash` cleared             | 30 days after entry   | abuse limiting is long over by then |
| `lost` / `spam` leads deleted | 90 days after entry   | nothing left to follow up           |
| every lead deleted            | 24 months after entry | a quote that old is not a lead      |

The `ip_hash` scrub does not move `updated_at` (the trigger skips updates that
only change `ip_hash`), so "last edited" on a lead stays honest. The attempt
log (`website_enquiry_attempts`) is service-role only and prunes itself daily.

### Working the leads: `/admin/leads`

Managers only (RLS: managers read; the column grant lets `authenticated` update
exactly `status`, `notes` and `next_follow_up_on` — nothing the visitor wrote
can be edited from the browser, and nothing is deleted from it). The screen
lists enquiries newest first, opens each in place with every field, a Reply
`mailto:` carrying the reference in the subject, status chips
(new → replied → quoted → won/lost/spam), notes and a follow-up date. "Open"
is new + replied + quoted; "All" adds the closed ones. Follow-ups due today or
earlier are flagged red and counted in the stat strip.

## Provisum emergency card in Apple Wallet (wallet-pass)

Wallet only accepts passes signed with a Pass Type ID certificate, and the key must not ship
inside the app. `wallet-pass` is the smallest possible signer: the Provisum app sends the
emergency-card fields the person chose to show, and gets back a signed `.pkpass`. Nothing from
the request is stored or logged. The writes: a salted IP hash per attempt and a bare timestamp per
signed pass, for the hourly quota (`0070`, `0071`, `0073`; deleted after a day and an hour), and
each app install's App Attest key id, public key and counter, with the days it was made and last
used and that day's count (`0072`, `0073`; no IP, nothing from a card, days only so no timestamp
ties a key to an attempt; row versions can still line them up for the day the attempts are held).
Whether the per-install key changes Provisum's "Data Not Collected" privacy label is the owner's
call before the App Attest build ships (the app's Release-1.2.md, "Apple Wallet signing service",
step 0).

- Code: `functions/wallet-pass/index.ts` (handler), `functions/_shared/wallet-pass.ts` (the fields
  it accepts and the one layout it builds), `pkpass-sign.ts` (PKCS #7 detached signature),
  `zip-store.ts`, `wallet-pass-art.ts` (generated by `node tools/build-wallet-art.js`, which draws
  `assets/wallet-pass/*.png` with `tools/draw-wallet-art.py` first; `--embed-only` skips drawing).
- Layout: a generic pass in the app's emergency red, no barcode. Front: blood type (header), the
  name with "BORN <year>", the allergies (or the conditions) beside the Star of Life sign plate,
  and who to call (or the preferred hospital; the contact's name is cut at a whole word, never
  right after "van" or "de"). Resuscitation wishes are only ever on the back, and the DNR line is
  a form's status ("Form on file" / "No form on file"): a bare "Yes"/"No"/"Ja"/"Nein" from an
  older app is turned into that status, never shown under "Do not resuscitate (DNR)". The back
  starts with the whole name, which the front may cut. The plate gives way when the allergies need
  the whole row (six images instead of nine).
- Request: every field but `serial` and `name` is optional. `updatedOn` (YYYY-MM-DD, the day the
  emergency card last changed) fills "Details as of" on the back; without it the pass shows the
  signing day, so older apps still get a pass. `_shared/wallet-pass-request.fixture.json` is the
  app's encoded request byte for byte (the same file is `ProvisumTests/Fixtures/wallet-pass-request.json`
  in the app, checked against `WalletPassRequest.encoded()`): change both together.
- Before a release that changes the front: the room budgets (`FRONT` in `wallet-pass.ts`) assume a
  375 pt iPhone. `node tools/wallet-pass-calibration.js` builds signed passes whose allergy line
  measures a known width by `textWidth` (195 to 330 pt, with and without the sign plate, a ruler,
  no allergies, a long name, the call row) and the German and Spanish stress passes (a
  39-character name, six allergies, the 19-character number "+49 171 555 0133 12" right-aligned),
  with the Pass Type ID from `PASS_CERT_PEM`, `PASS_KEY_PEM` and `PASS_WWDR_PEM` exported in your
  own shell (a device or Simulator opens nothing else). Open them on a 375 pt and a 430 pt iPhone
  (drag the files onto a Simulator window, or AirDrop them), screenshot the fronts, and set
  `FRONT.besideThumbnail` and `FRONT.fullWidth` to the widest uncut value minus 4. If Wallet cuts
  the number on a stress pass, raise `FRONT.nameMin` so a long number stands alone. Not done yet:
  the budgets are still the ones measured from SF Pro, not from a device.
- Tests: `npm test` builds a whole pass with a throwaway CA and verifies it with `openssl`.
- Quota (`0071`, `0073`): every attempt counts against its caller (IP, or IPv6 /64, and also its
  /56 and /48, so a routed block is one caller), refused ones too; only a pass about to be signed
  counts toward the global ceiling, so one client can no longer use it up for everyone, and a
  request without valid App Attest proof can take only 500 of its 2,000 places. An attested key
  makes at most 30 passes a day. `supabase/tests/33-wallet-pass.sql` proves the SQL.
- App Attest (`0072`, `_shared/app-attest.ts`, `_shared/wallet-pass-flow.ts`): the app attests a
  Secure Enclave key once (`POST …/wallet-pass/challenge`, then `…/wallet-pass/attest`) and signs
  every request with an assertion over the body and a fresh challenge. Verified with Web Crypto
  against Apple's App Attestation root (pinned in the code), tested on real Apple-issued objects
  and on constructed ones. It refuses nothing until the secret `WALLET_REQUIRE_ATTEST` is `on`;
  the rollout is in `functions/wallet-pass/MOVE.md`.
- Dependencies: node-forge only, pinned to 1.4.0 in the import and in
  `functions/wallet-pass/deno.lock`. The database calls are plain PostgREST requests
  (`_shared/wallet-pass-db.ts`), so supabase-js is not loaded beside the health details.
- Its own project: `functions/wallet-pass/MOVE.md` (Supabase secrets are project-wide).

### One-time setup (needs the Apple Developer account)
1. developer.apple.com → Certificates, IDs & Profiles → Identifiers → **+** → **Pass Type IDs**.
   Description "Provisum emergency card", identifier `pass.app.veyago.Provisum.emergency`.
2. Open it → **Create Certificate**. Make the request in Keychain Access → Certificate Assistant →
   *Request a Certificate From a Certificate Authority* (saved to disk), upload it, download
   `pass.cer` and double-click it.
3. In Keychain Access, find the certificate ("Pass Type ID: pass.app.veyago.Provisum.emergency"),
   expand it so its private key shows, select both → Export → `provisum-pass.p12` with a password.
4. Download Apple's WWDR intermediate (G4): https://www.apple.com/certificateauthority/AppleWWDRCAG4.cer
5. `tools/wallet-pass-secrets.sh ~/path/provisum-pass.p12 ~/Downloads/AppleWWDRCAG4.cer`
   (asks for the .p12 password; sets PASS_TYPE_ID, PASS_TEAM_ID, PASS_CERT_PEM, PASS_KEY_PEM,
   PASS_WWDR_PEM and WALLET_IP_SALT).
6. `supabase db push` (the quota migrations 0070, 0071 and 0073, and 0072 for App Attest), then
   `supabase functions deploy wallet-pass --no-verify-jwt`. In its own project, run only those
   four migrations instead (MOVE.md).
7. In the App ID `app.veyago.Provisum`, turn on the **Wallet** capability and add the pass type,
   so the app can see whether the card is already in Wallet and replace it.

The certificate expires after a year; repeat steps 2–5 before it does (passes already in Wallet
keep working).
