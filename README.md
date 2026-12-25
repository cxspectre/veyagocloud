# veyago.cloud

The Veyago studio portfolio — a fast, static site showcasing our apps (Provisum and the
Veyago travel app) with the privacy policies.

## Structure

| File | Purpose |
|------|---------|
| `index.html` | Studio home — hero, apps, product showcase (screenshots), studio values |
| `provisum/` | **Provisum** product page. The App Store link (`id6814971530`) sits in the hero badge, the badge at the foot, the smart-banner meta tag and the structured data |
| `provisum-privacy/` | **Provisum** privacy notice (on-device storage, optional iCloud sharing and Apple Wallet pass signing) — use `/provisum-privacy/` for Provisum's App Store listing |
| `privacy/` | **Veyago Inc.** company / travel-app privacy policy |
| `styles.css` | Shared design system (navy `#09111F` + parchment `#D4C9A8`) |
| `assets/` | App screenshots + favicon |
| `vercel.json` | Hosting config — `cleanUrls: true`, no build step (see **Deploy**) |
| `CNAME` | Legacy GitHub Pages artefact; the live site is served by Vercel |
| `nl/`, `de/` | Generated locale twins of `websites/` — never edit by hand, run `npm run build:locales` |
| `projects/<slug>/` | Generated research papers — edit `data/research/<slug>.md`, run `npm run build:essays` |
| `tools/` | Build scripts and the `npm run check` gate, with their tests (see **Scripts and checks**) |
| `supabase/tests/` | SQL suites run against the live database inside a rollback — `npm run check:db` |
| `docs/workspace-backend.md` | The Veyago Workspace backend: schema, who can see what, connecting Gmail/Calendar |
| `business/`, `audits/` | The Business side's home page, and the Microsoft 365 & software audits offer (Audit, Deep Audit, Software Spend Review; its scope-call form goes through `website-enquiry` with no package, so the `/audits/` page path is what marks it) |
| `tools/lib/chrome.js` | The header, mobile drawer and footer tagline for both sides of the site — see **Private \| Business** below. `npm run sync:chrome` writes them into the hand-authored pages |
| `tools/lib/entity.js` | The site-wide entity graph — the `Organization`, `WebSite` and `Person` JSON-LD nodes every page repeats. Change a company fact here, then `npm run sync:entities` |
| `feed.xml` | Generated RSS for the journal and the research papers — written by `npm run build`, never by hand |
| `docs/seo-keywords.md` | What the Position Tracking campaign should measure, and which page answers each query |
| `.github/workflows/` | `check.yml` (tests + checks on every PR), `publish.yml` (Supabase → static export), `drift.yml` |

## Deploy (Vercel)

The live site is served by **Vercel**, not GitHub Pages. `vercel.json` does no build —
`outputDirectory` is the repo root, so the committed HTML/CSS/JS ships verbatim. Pushing the
branch set as Vercel's **Production Branch** (Project → Settings → Git) redeploys; check the
dashboard rather than assuming it is `main`. The apex `veyago.cloud` redirects to
`www.veyago.cloud`, which every canonical tag on the site points at.

### ⚠️ Never add a root `<name>.html` next to a `<name>/` directory

`cleanUrls: true` publishes `services.html` under the extensionless key `services`, which
collides with the `services/` directory — and the exact file match wins, so **both `/services`
and `/services/` would serve `services.html` instead of the real page**. Twelve legacy
redirect stubs did exactly that and put every subpage into an infinite refresh loop.

You do not need redirect stubs for the old flat URLs: `cleanUrls` already issues an
unconditional `308` from `/x.html` to `/x`, query string preserved, whether or not `x.html`
exists.

Note that `tools/serve.py` resolves such a collision the *opposite* way (directory wins), so
this class of bug is invisible on `npm start` — verify URL changes against a real deployment.

## Private | Business

The header has a two-way switch next to the logo. **Private** is the apps (home at `/`),
**Business** is what Veyago does for companies (home at `/business/`). Both are real,
indexable pages; the switch is two links.

- **Every page has a side**, set once in `SIDE_OF` in `tools/sync-chrome.js`: Private
  (`/`, apps, Provisum, papers, wallpapers), Business (`/business/`, websites, audits,
  cockpit, services) or shared (`null`: company, team, approach, support, legal, terms,
  privacy, and the journal, whose articles are read from both sides). The generated
  journal gets the same from `tools/lib/journal-pages.js` (`side: null`). A new page with the site header must be added there, or the sync
  refuses to guess.
- The switch is two plain links in a `<nav>`, the side on show marked `aria-current`.
  Not a radio group: each option loads another page, and arrowing through a radio group
  must not do that.
- A page with a side carries only that side's menu and writes the side to
  `localStorage` (`veyago.side`) when visited. A **shared** page carries both menus,
  tagged `data-for`, and `styles.css` hides the other one by `html[data-side]`.
  `assets/js/side.js`, loaded blocking in the head of shared pages only, sets that
  attribute from storage before the first paint, so the menu never flickers.
- Nothing is sent anywhere and no cookie is set; without storage a page shows its own
  side (shared pages: Private). The Privacy Policy lists the key.
- On a phone the switch takes its own row under the logo; `--nav-extra` in `styles.css`
  is that row's height, and everything that clears the fixed header adds it.

To change a menu, edit `SIDES` in `tools/lib/chrome.js`, then `npm run sync:chrome`,
`npm run build:essays` and `npm run build:locales`.

## Journal, Wallpapers & Admin (content tooling)

Articles and wallpapers are authored in a private, `noindex` admin (`/admin`, backed by
Supabase) and **exported to static HTML by a local build**, so the public site stays static,
fast, and free of third-party calls. The public pages never talk to Supabase.

- **First-time setup:** follow [`supabase/README.md`](supabase/README.md) — create the Supabase
  project, apply the migrations in `supabase/migrations/`, create your single admin user, then fill in
  `admin/supabase-config.js` and a local `.env` (`SUPABASE_URL`, `SUPABASE_ANON_KEY`).
- **Write / manage:** open `/admin`, sign in, write articles in the block editor, upload wallpapers.
- **Publish to the live site:**
  ```bash
  npm install            # one time — build-only devDependencies (never shipped to the browser)
  npm run build          # reads PUBLISHED rows from Supabase → writes /journal, /wallpapers, /assets/*
  npm test               # unit tests for the renderer + sanitiser
  ```
  Then commit + push — Vercel redeploys. Preview the look without Supabase:
  `node tools/build.js --fixture data/journal/sample-article.json` (reset with `…/empty.json`).
- **Research papers** (separate, existing): `npm run build:essays` regenerates `/projects/<slug>/`
  from `data/research/<slug>.md`; `npm run check` fails if the committed pages drift from the sources.
- **Newsletter:** the capture form is first-party and makes **no** network call until a visitor
  subscribes. Wire your provider endpoint in `assets/js/newsletter.js` once you choose Buttondown/Ghost.

## Scripts and checks

Node 22 (`.nvmrc`, `engines` in `package.json`). Run `npm ci` once; every dependency is build-time
only and nothing here is shipped to the browser.

| Command | What it does | Run it when |
|---------|--------------|-------------|
| `npm start` | Serves the site at http://localhost:8765 with the same headers as `vercel.json` (`tools/serve.py`) | Previewing locally |
| `npm run build` | Reads published rows from Supabase and rewrites `/journal`, `/wallpapers`, `/apps/<slug>/`, `assets/js/site-config.js` and the generated block of `sitemap.xml` | Publishing content authored in `/admin` (this is what `publish.yml` runs) |
| `npm run build:essays` | Renders `data/research/*.md` into `/projects/<slug>/index.html` | After editing a paper, or the shared chrome in `tools/lib/chrome.js` |
| `npm run build:locales` | Writes the static `/nl/` and `/de/` twins of the pages listed in `tools/build-locales.js` (`PAGES`) from `i18n/<code>.js` | After editing `websites/index.html` or a dictionary; `npm run build:locales -- --check` only reports untranslated strings |
| `npm run sitemap:lastmod` | Refreshes `<lastmod>` on the hand-written `sitemap.xml` entries from git history | Before committing a change to a hand-written page |
| `npm run shots:work` | Retakes the portfolio screenshots on `/websites/` (`tools/capture-work-shots.js`) into `assets/work-*.webp`, driving a local Chromium; needs `cwebp` | When a site in the Recent work grid has been redesigned, or a new one joins it |
| `npm run sync:chrome` | Writes the header, the page's side on `<html>`, `assets/js/side.js` (shared pages only) and the footer tagline from `tools/lib/chrome.js` into every hand-authored page | After changing a menu in `tools/lib/chrome.js`, or adding a page — `npm run check` fails if any page has drifted |
| `npm run sync:entities` | Writes the canonical `Organization` and `WebSite` JSON-LD nodes from `tools/lib/entity.js` into every hand-authored page | After editing `tools/lib/entity.js` — `npm run check` fails if any page has drifted |
| `npm run build:og` | Draws the missing share cards in `assets/og-*.png` from the template in `tools/build-og-images.js`, driving a local Chromium; `-- --force` redraws them all | When a page gets a headline worth its own link preview |
| `npm run journal:fixture` | Rebuilds `data/journal/published.json` from the committed `/journal/` pages, so the journal can be rebuilt without Supabase; `-- --verify` proves the round trip is lossless | Before editing an article offline — see **Editing an article without Supabase** |
| `npm test` | Unit tests (`node --test`) for the builders, sanitiser, verifier, admin and public scripts | Before every commit |
| `npm run check` | The pre-merge gate (`tools/check.js`), eight checks: no third-party requests on the public site, full locale coverage, generated essays and twins fresh, generated tree sound, one entity graph across every page, the site chrome from `tools/lib/chrome.js` on every page, cache-busted assets, and the on-page signals below | Before opening a PR — `check.yml` runs `npm test` and `npm run check` on every PR and push to `main` |

`npm run check` names the file and the command that fixes it (for example
`STALE  nl/websites/index.html — … regenerate with npm run build:locales`). The external-request
scan takes its allowlist from the public Content-Security-Policy in `vercel.json`, so a new
third-party host must be a deliberate change there first — see
[`docs/security-headers.md`](docs/security-headers.md). Plain `<a href>` links are navigations,
not requests, and are never flagged.

### On-page signals (`tools/check-pages.js`)

Every rule in this check is something a search audit flagged once and should never come back:

- a `<title>` at most 60 rendered characters, unique across the site
- a meta description between 110 and 160 characters, unique across the site
- exactly one `<h1>`, and no `<h3>` shipped twice inside `<main>`
- an absolute canonical (a `noindex` page is exempt, and must not claim one)
- a visible breadcrumb trail and a `BreadcrumbList` with the same number of steps
- structured data that parses, with no `@id` declared twice on a page
- every `FAQPage` question and answer present on the page word for word, which is
  what Google requires before it will use them
- no `<li>` outside a list

Pages that are generated get their metadata from the builder rather than the file, so a
failure there is fixed in `tools/lib/journal-pages.js`, `tools/lib/wallpaper-pages.js` or
`tools/build-essays.js`, then rebuilt.

### Editing an article without Supabase

`npm run build` needs Supabase credentials, and rebuilding `/journal/` from a partial fixture
would silently drop the articles it does not contain. `npm run journal:fixture` reads the
committed pages back into the block shape the builder expects:

```bash
npm run journal:fixture -- --verify     # prove the round trip is lossless first
npm run journal:fixture                 # write data/journal/published.json
# edit the fixture, then:
node tools/build.js --fixture data/journal/published.json
```

The fixture is a convenience, not a second source of truth: an edit made this way still has to
go back into Supabase (or into `data/journal/drafts/`) or the next `npm run build` overwrites it.

## App Store privacy URL

Use **`https://www.veyago.cloud/provisum-privacy/`** as Provisum's privacy policy URL in App
Store Connect, and **`https://www.veyago.cloud/support/`** as the support URL — the page has a
Provisum block with an anchor at `/support/#provisum`. Both must resolve without a redirect
chain, which they do. The marketing URL is `https://www.veyago.cloud/provisum/`.

## ⚠️ Please review before going live

- **Contact email** — everything points to `hello@veyago.cloud`. Make sure that inbox exists / forwards.
- **`privacy/` data sections** — the travel-app "Information we collect / How we use it"
  sections are written to be accurate for a typical destination-discovery app. Confirm they
  match what the Veyago app actually does (e.g., location, analytics provider) and adjust.
- **Veyago app links** point to `https://veyago.app` — update if that domain differs.
- **Provisum screenshots are pre-composited device frames.** `assets/provisum-<slug>-{330,660}w.webp`
  and the matching `-dark-` pair are the app screen already sitting inside Apple's Design
  Resources frame (iPhone 18 Pro Max, Silver for light, Black for dark), 1470x3000 with
  everything outside the device transparent. Use them as supplied: no crop, no recolour, no
  CSS filter or shadow. `.pv-device` sizes them; there is no drawn bezel any more.
- **Type.** The Provisum pages use the site-wide `--font` stack for headlines and reading
  passages alike, so veyago.cloud is set in one face throughout. That stack begins
  `-apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text"`, which the Provisum
  page brief (section 5.1) had asked the product pages to avoid on licence grounds; the
  one-typeface decision supersedes it. If that licence question is revisited, drop the two
  explicitly named `SF Pro` families from `--font` and the system keywords still resolve to
  the platform UI font.

## Press kit

The press section lives at `/company/#press`. Update `company/index.html` and
`assets/veyago-press-notes.txt` together when company or product facts change.
The Dutch/German pages are generated; add new copy to the locale dictionaries
and run `npm run build:locales`.

`python3 tools/build-press-pdf.py` builds the PDF using ReportLab, fonttools and
Brotli. It reads the committed press notes and locally hosted Inter / IBM Plex
Mono fonts (licenses in `assets/fonts/`). Then run
`python3 tools/build-press-kit.py` to rebuild the ZIP from committed assets.
The full-size Veyago icon is preserved from the original kit.

Use `assets/css/press.css` for the press section's document-system styling.
Bump the press CSS and ZIP query versions in the Company page when replacing
those downloads, then regenerate the locale pages and run `npm run check`.
