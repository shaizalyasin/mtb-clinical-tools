# mtb-clinical-tools

The MTB features, as a standalone bundle.

This repo builds two files:

```
dist/mtb-tools.js
dist/mtb-tools.css
```

Those get served from anywhere static, and an unmodified cBioPortal is pointed
at them through a `custom_tabs` entry in its `frontend.json`. cBioPortal loads
them into its own page and calls a global we expose. No cBioPortal source is
patched, and no cBioPortal image is rebuilt.

It holds two tabs, both mounted from the same bundle:

- **MTB Demo**, whose only job is to prove the mechanism works against a real
  portal. The real MTB features move in alongside it.
- **Prognosis**, which scores the open patient with the survival model in
  [`mtb-survival-model`](https://github.com/shaizalyasin/mtb-survival-model)
  and shows a Kaplan-Meier plot, a percentile within the patient's cancer type,
  and what drove the estimate.

The second tab is the more interesting evidence. It was added without touching
a single line of cBioPortal, without a rebase, and without adding a row to
[CONTRACT.md](CONTRACT.md).

## Why this exists

The MTB features currently live as hardcoded React components inside a fork of
`cbioportal-frontend`. That fork has to be rebased against upstream forever, and
it can't be shared with another institution without shipping them a whole
portal build.

Moving the features out here changes the upgrade story from "rebase a fork" to
"bump an image tag", with one caveat documented in
[CONTRACT.md](CONTRACT.md), which is a short per-upgrade check rather than a
merge.

## What the demo tab does

It reads the live `PatientViewPageStore` out of the running portal and renders:

- study / patient / sample identifiers
- the sample list, the mutation count, and the clinical-event count

The counts start as *loading…* and resolve on their own a moment later. **That
transition is the entire point.** It is what distinguishes reading the portal's
live, reactive MobX store from reading a value scraped out of the URL at mount
time. If a count never leaves *loading…*, the contract has broken. See
[CONTRACT.md](CONTRACT.md).

The panel also shows how many times it has mounted this page load, so switching
away and back is visibly exercising the mount/unmount path rather than doing
nothing.

A second panel, talking to an authenticated backend, appears only when the
deployment turns it on through `customParameters.mtbBackend`. It is off in the
plain demo. See the auth overlay in the deployment repository.

## What the Prognosis tab sends out

It fetches the patient from cBioPortal's REST API under the signed-in user's
own session, so the risk service needs no portal credentials and has no route
back to the portal. But cBioPortal's responses carry `studyId`, `patientId` and
`sampleId` on every row, along with the full genomic coordinates of every
variant, and the first version of this tab forwarded all of it verbatim. The
service was being handed an identified record even though it read none of those
fields.

[`src/portalApi.ts`](src/portalApi.ts) now reduces the payload to the fields
the model actually reads, in the browser, before anything leaves the page.
There is exactly one place where portal data can become a request body, which
is what makes that checkable. `risk/verify-risk.mjs` in the deployment
repository reads the real POST body and fails if an identifier appears in it,
so this cannot quietly regress.

Alongside the data, the tab sends what the data covers. For each profile it
reads the portal's gene-panel data for the sample: whether the sample was
profiled, and if so which genes its panel tested, taken from the portal's own
panel definition. That lets the service tell "tested, nothing found" from
"never tested" for any panel the portal knows, not only the ones the model was
trained on. A study without a copy-number profile, or a copy-number request
that fails, is sent as "not profiled", so the model treats copy number as
missing instead of reading an empty list as a tumour with no copy-number
changes. A sample with no mutation data is not scored; the service says why
and the tab shows that reason.

## How it attaches

cBioPortal's `custom_tabs` mechanism is JS injection into the portal's own page
rather than an iframe. The portal:

1. appends each `pathsToCSS` entry as a `<link>` and loads each `pathsToJs`
   entry as a `<script>` (caching the resulting promise per tab),
2. looks up `mountCallbackName` on `window`,
3. calls it as `(div, tab, url, store, autorun, isUnmount)`.

Because it is the same document and the same origin, the callback gets the
portal's real MobX `autorun` and can subscribe to the portal's real store. The
bundle ships its own React and does *not* ship MobX; reactivity comes from the
injected `autorun`, which is what binds it to the host's observable graph.

One wrinkle worth knowing up front: at 6.4.4 the `store` argument arrives as
`null` on the patient page, so the store is read from
`window.patientViewPageStore` instead. Both paths are handled. The details, and
why, are in [CONTRACT.md](CONTRACT.md).

## Layout

| File | What it holds |
| --- | --- |
| [`src/portal.ts`](src/portal.ts) | **Every** dependency on cBioPortal internals, isolated on purpose |
| [`src/index.tsx`](src/index.tsx) | Registers `window.renderMtbDemoTab` and `window.renderMtbPrognosisTab` |
| [`src/mount.tsx`](src/mount.tsx) | Mount/unmount lifecycle, idempotency, autorun disposal |
| [`src/snapshot.ts`](src/snapshot.ts) | Reads store fields the way upstream does |
| [`src/DemoTab.tsx`](src/DemoTab.tsx) | The React component |
| [`src/AuthPanel.tsx`](src/AuthPanel.tsx) | The authenticated-backend panel, shown only when the deployment enables it |
| [`src/mountPrognosis.tsx`](src/mountPrognosis.tsx) | Same lifecycle, for the Prognosis tab |
| [`src/PrognosisTab.tsx`](src/PrognosisTab.tsx) | Risk result, percentile, attributions |
| [`src/KaplanMeier.tsx`](src/KaplanMeier.tsx) | Survival curves as inline SVG, no chart library |
| [`src/portalApi.ts`](src/portalApi.ts) | cBioPortal's **public REST API**, not internals, so not part of the contract |
| [`src/riskClient.ts`](src/riskClient.ts) | Calls the risk service |

Keeping the contract in one file is deliberate: an upgrade check is a read of
`src/portal.ts` against the new tag, not an audit of the whole repo.

## Working on it locally

The bundle is not a website. It is a fragment that mounts into cBioPortal's
page, so on its own there is nothing to open. For iterating on a component
without running a portal, there is a harness:

```bash
npm install
npm start          # http://localhost:8081
```

`dev/index.html` fakes the mount contract: it builds a stand-in store with the
same field names and `isPending` / `isComplete` / `result` shape as
cBioPortal 6.4.4, supplies a minimal `autorun`, and calls the mount callback the
way the portal does, starting pending then resolving, so the loading
transition is exercised. Buttons let you re-fetch, unmount and remount.

It is a development aid, not evidence. It cannot show that the contract still
holds, because it is our own imitation of the portal; only `verify.sh` in the
deployment repository does that, against a real cBioPortal. When the real store
changes, the harness has to be updated too, which is intended, since it should
break when the contract does.

The harness also serves the Prognosis tab. That tab needs two things the
harness does not host, so `webpack.config.js` proxies both onto its own origin,
reproducing the same-origin arrangement the tab gets in a real deployment:

```bash
# in the mtb-survival-model checkout
make serve                       # risk service on :8000

# here
npm start                        # proxies /api and /risk
```

`/api` goes to `https://www.cbioportal.org` by default, so a real patient can
be loaded without running a portal at all. Override either target:

```bash
DEV_PORTAL=http://localhost:9090 DEV_RISK=http://localhost:8000 npm start
```

## Build

Via Docker, which needs nothing installed locally:

```bash
docker build -t mtb-clinical-tools .
docker run --rm -p 8081:80 mtb-clinical-tools
```

Or directly, with Node 22 on Linux or inside WSL:

```bash
npm install
npm run build      # -> dist/
npm run dev        # watch mode
npm run typecheck
```

## Adding a real feature later

1. Add a component, and add whatever store fields it needs to the interfaces in
   `src/portal.ts`, so the contract stays inventoried in one place.
2. Read those fields in `src/snapshot.ts`, gating on `isPending` / `isComplete`
   before touching `.result`.
3. If it needs a second tab, export another global and add a second
   `custom_tabs` entry. One bundle can back many tabs.

Features that need their own backend (FhirSpark, and anything else that talks to
a service) will need that service reachable from the browser and, if it is on
another origin, CORS on that service. The bundle itself stays a static file.

## Deploying it

See the companion deployment repository,
[`mtb`](https://github.com/shaizalyasin/mtb), which brings up
official cBioPortal 6.4.4 with this bundle injected and verifies it in a
browser.
