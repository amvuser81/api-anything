# Browser operator pick audit (2026-12-20)

State: fixes from the "Next fixes" list below were applied on 2026-12-21. The YouTube results
bug (a site search page with no prices went to Google instead of opening its top result) was
fixed in the same pass. The runtime copy in `D:\api-anything` was synced from this worktree
after the fixes.

## What the change does

- `AgentEngine` calls the site's read-only api-anything search operation once per site, query and
  set of limits (size, budget, distance), with a 20 s timeout, and ranks the returned items with
  `pickFromResult` (`src/agent-pick.ts`). The planner opens the picked item URL directly
  (`site-pick:<site>:<query>` navigate, step 4 and step 7b in `src/agent.ts`) and falls back to the
  site's results URL when there is no pick.
- `sites/amazon.json` search recipe now also extracts `url` (`a.a-link-normal@href`). Checked on a
  live results page: 22 of 22 cards got a link (16 product paths, 6 `/sspa/click` sponsored links).
- `parseAgentTask` accepts `{ siteNames }`; `stripSitePhrase` then accepts a bare leading site name
  ("amazon cheapest diesel heater") when the word names an installed or bundled site
  (`PilotCatalog.names()`).
- `docs/PILOT.md` describes the direct jump and its limits.

## Verified

- `npm run check`, `npx biome check` on the changed files, `npm run lint`, `test/agent.test.ts`,
  `test/pilot.test.ts` and `test/registry.test.ts` all pass.
- Live engine plan with the real catalog: "amazon cheapest diesel heater" gave a first plan in
  6.6 s that navigates to the VEVOR Diesel Heater 8KW Basic Orange ($76.25) product URL, note
  "api-anything amazon.search found ..."; the second plan took 6 ms (cached).
- Not verified live: the Chrome side-panel flow (Thinking -> note -> navigate -> item page -> done).

## Audit report (freebuff-auditor, one pass)

Scores: SPEC 6/10, DESIGN 5/10, CORRECTNESS 5/10, QUALITY 6/10.

### Spec gaps

1. The pick only lands on Amazon-shaped URLs. `DETAIL_PATH_RE` has no `/itm/`, `/ip/`, `/p/` or
   `/site/...`. Probe: pick -> `https://www.ebay.com/itm/123456` -> the planner sends the tab to
   Google `site:ebay.com ...` (step 13); same for a Walmart `/ip/...` page.
2. A bare leading site name hijacks ordinary tasks with the real 245-name list: "trip to paris" ->
   trip.com, "apple pie recipe" -> apple.com, "target practice" -> target.com, "steam iron" ->
   `steam.search(term="iron")` and a game page.
3. Not exercised end to end in Chrome.

### Design notes

1. `src/agent.ts` is 2187 lines; `agent-pick.ts` imports 11 helpers from it and its ranking
   duplicates the ranking in `relevantItems`.
2. "This page is the picked item" is inferred twice and differently (`isDetailPath` in the planner,
   `onSitePage && isDetailPath` in `AgentEngine.findPick`); neither knows the page came from a
   `site-pick:` navigate.
3. Catalog names are threaded into the pure parser and back out; `callPick` re-derives the call
   args with `pickSearchOperation([op], task.query)`.

### Correctness bugs (all reproduced by the auditor)

1. Picked page is not terminal (see Spec gap 1).
2. Leading-name false positives (see Spec gap 2).
3. A distance task still calls the site, then `pickFromResult` returns `undefined` for
   `task.withinMiles`: 7-12 s and site budget spent for nothing. Move the check before `catalog.call`.
4. The negative cache never expires: one timeout or failure disables the pick for that query until
   the server restarts. Add a short TTL for failures (or cache successes only).
5. Size-unavailable after a pick can end the run: when the landed URL differs from `pick.url` after
   normalization (canonical redirect), the "page that led here" search selects the `site-pick:`
   navigate itself (`from.url` equals the pick URL), navigates back to the same item, then
   `attempted(backKey)` -> done "This item does not show size 14". Skip `site-pick:` entries when
   choosing the back target.
6. Minor: `PICK_TIMEOUT_MS` (20 s) is under tier 2's own 30 s budget; the abandoned call keeps
   running after the timeout.

### Quality notes

1. `LINK_KEYS` (18 entries) and the key arrays can be smaller; the ranking duplicates `relevantItems`.
2. The `withinMiles` early return is in the wrong layer; the cache key has a never-useful
   `withinMiles` part.
3. `docs/PILOT.md` does not mention the bare leading site-name rule, the remembered failure, or the
   skip when the tab is already on a site item page. `sites/amazon.md` added an unwrapped line.
   Tests miss the non-detail-path pick page and the leading-name false positives.

## Fixes applied (2026-12-21)

1. Bare leading site name: `stripSitePhrase` now requires a shopping cue word (`SITE_CUE_RE`) in
   the rest of the task. "trip to paris", "apple pie recipe", "target practice", "steam iron"
   and "amazon diesel heater" (no cue) stay queries; "amazon cheapest diesel heater" is still the
   Amazon task. Follow-up: price and distance words (under, price, near me, miles, shipping) were
   removed from the cue list, so "steam iron under $30", "steam iron price", "apple pie under 30
   minutes", "target practice near me" and "trip to paris under $1500" stay queries too. Test
   covers these variants.
2. A page reached by a `site-pick:` navigate counts as the item page on any URL path
   (`pickedPage` in `planAgentStep`), so steps 7b, 12 and 13 do not act on it. `DETAIL_PATH_RE`
   also accepts `/watch`, `/itm/` and `/ip/` pages. Test added with a non-detail path.
3. Distance tasks skip the site call in `findPick` before `catalog.call`; `withinMiles` was
   removed from the cache key and from `pickFromResult`. Engine test added.
4. Failed or empty picks are cached for 60 seconds (`PICK_FAIL_TTL_MS`); good picks stay cached.
   Engine test added with an injected clock.
5. The size-unavailable back choice ignores `site-pick:` navigate entries, so the run goes back
   to the page before the pick and then reaches the site's results page. Test added.
6. `docs/PILOT.md` describes the leading-name cue rule, the 60 second retry, the results page
   without prices, and the picked item page.
7. YouTube bug: `relevantItems` now reads result links on a results route (`isListingRoute`) when
   the page shows no priced cards, and `candidatesOf` / `linkItemFromElement` keep those links on
   the same host. A YouTube watch page counts as a detail page. Tests added for the results page
   and the watch page. Follow-up after review: on a results route priced cards and unpriced links
   are merged on the page host only; navigation, channel, profile, feed and shorts links are
   skipped; item links rank before other links; prices are compared only when at least half of
   the candidates show one; a typo query with no token match falls back to the first item link;
   steps 12 and 13 are skipped on a results page reached by `site-search:` and the run stops with
   "could not find a matching result" instead of searching Google. Step 14 reports the pick's
   price on a picked item page instead of the first amount in the page text. Tests added for
   guide links, a `$` title plus off-site ad card, the typo query, the empty results page and the
   picked price.
8. Open notes: `src/agent.ts` is still large and the ranking in `agent-pick.ts` shares the
   sort idea with `relevantItems`; `PICK_TIMEOUT_MS` (20 s) is below api-anything's 30 s tier 2
   budget, so an abandoned call can keep running; live Chrome run is tracked outside this file.

## Follow-up (2026-12-21): bare site names, play, eBay, a new task on an item page

- `stripSitePhrase` accepts any bare leading site name the catalog lists, without a cue word, so
  `youtube cookie` and `ebay cars` resolve to their sites. Ordinary-word site names are left out
  of `PilotCatalog.names()` through a new `genericName: true` spec flag (apple, archive,
  booking, commons, crates, greenhouse, kiwi, lever, steam, target, trip, workday, bing,
  guardian, meetup), so "trip to paris", "steam iron under $30", "guardian angel meaning",
  "meetup ideas" and "bing cherries" stay web queries. `search <site> for <query>` names the
  site too.
- `parseAgentTask` reads a `play`/`watch` command at the end (`youtube cookie play`, `youtube
  horses play`, "go to youtube and search for cars then play me a video") or before the query
  (`play youtube cookie`, `youtube play cookie`, "go to youtube and play cars", "play horses on
  youtube") into `task.play` and strips it from the query. `play` counts only when the task names
  a site; `playstation`, `replay` and `cats play` keep it in the query. A play command makes the
  action `find`.
- `taskWantsPick` limits the api-anything pick and result clicking to tasks that ask for one item
  or video. A plain `{site} {query}` task stops on the site's results page with "Showing {site}
  results for …" and does not call the site operation. Such a task is never settled on a matching
  video page and never opens a single Google site result: steps 4b and 5 send it to the site's
  results URL.
- Step 4b: on a page of the named site that does not answer the query (another video, another
  results query, a home page), the planner opens the pick or navigates straight to the site's
  results URL; steps 4b and 7b share one helper (`openPickOrResults`). `findPick` no longer
  skips every detail page: only an item page that names the query skips the call, so a new task
  on an old video page gets its own video. `onTaskPage` compares a results page's URL query (`k`,
  `q`, `search_query`, `_nkw`, ...) with the task query. `tokenScore` now matches plural query
  words against singular page words without junk stems (`horses` -> `horse`, `watches` -> `watch`).
- `pickFromResult` fills a single-id item URL template from an `id` field when the answer has no
  link: `detailTemplates` reads read-only triggers with one required placeholder whose operation
  name is not a collection (YouTube `getVideo`: `watch?v={videoId}`). The planner does not press
  play; it relies on the watch page's autoplay. `youtube cookie play`,
  `youtube horses play` and the "cars then play me a video" phrase now navigate directly to a
  watch URL; a picked watch page reports "Playing “…”".
- `sites/ebay.json` adds a read-only `search` op with trigger `https://www.ebay.com/sch/i.html?_nkw={q}`
  so the catalog knows eBay and the planner opens results directly. Plain requests from this
  machine (curl, Node fetch, headless Chrome) get HTTP 403, but the browser operator's
  page-context call in the user's Chrome works: the HTML recipe reads `ul.srp-results > li.s-card`
  (older `li.s-item`) cards, the first span of `.s-card__title` (skips the clipped "Opens in a
  new window or tab" text) and `.s-card__price`. No check row is claimed (see `sites/ebay.md`).
- `resolveSite` caches the site lookup but recomputes `searchUrl` and `opName` for each task's
  query, so a later task on the same site never reuses the first task's search URL.
- Follow-up after the audit pass: the parser accepts `play` before the query and `search <site>
  for <query>`, and `play` outranks the open verb; plain browse tasks no longer stop on a matching
  detail page or on a Google site result; `genericName` also covers bing, guardian and meetup;
  `detailTemplates` decides by operation name (camel-case words), not description text; the
  pick/results navigation is shared by steps 4b and 7b; `hasToken` drops only real plural endings;
  docs say the planner does not press play or confirm playback.
- Verified: `npm run check`, `test/agent.test.ts`, `test/pilot.test.ts` and `test/registry.test.ts`
  pass. Live engine plan with the real catalog (Google start page): `youtube cookie` → results
  URL in 0.0 s with no site call; `youtube cookie play` → watch URL for "R. Kelly - Cookie
  (Lyrics)" (3.1 s); `youtube horses play` → watch URL for "Out of Hundreds of Wild Horses, One
  Stood Out…" (1.0 s); "go to youtube and search for cars then play me a video" → watch URL for
  a Pixar Cars episode (1.9 s); `ebay cars` → eBay results URL in 0.0 s; `ebay find a chevy
  tahoe` → eBay results URL after the failed call (14.7 s); "trip to paris" and "steam iron" →
  Google searches.
- Live Chrome side-panel run (runtime copy `D:\api-anything`, extension server port 8790, normal
  Chrome window): from a YouTube watch page "go to youtube and search for horses" opened "Out of
  Hundreds of Wild Horses, One Stood Out…" directly (playing, no results or Google page);
  "youtube cookie" opened YouTube results for cookie and stopped with "Showing YouTube results
  for “cookie”" (no pick, no video); "youtube cookie play" opened "R. Kelly - Cookie (Lyrics)"
  with "Playing …"; "youtube horses play" from that watch page opened the horses video with
  "Playing …"; "go to youtube and search for cars then play me a video" opened "Cars On The
  Road … | Pixar Cars" with "Playing …"; "ebay cars" from a YouTube watch page and again from
  an eBay item page opened "Cars for sale | eBay" with "Showing eBay results for “cars”";
  "ebay find a chevy tahoe" from the eBay results page opened the 2017 Chevrolet Tahoe K1500 LS
  listing (`/itm/147737818851`, a $1.00 placeholder price) directly in about 14 s, and again in
  about 13 s after the title-selector fix (clean title, no "Opens in a new window or tab"
  suffix). Every task stayed in the same tab and opened no intermediate Google, results or item
  pages.
- Not verified: playback beyond autoplay (the planner does not press play), other eBay queries
  or listings, and `test/cli.test.ts` (timed out in this environment before the rebase and was
  not rerun).
