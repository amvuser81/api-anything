# Browser operator pick audit (2026-12-20)

State: worktree change reviewed by one audit pass (`freebuff-auditor`). No fix from this audit is
applied yet. Continue from the "Next fixes" list below. The runtime copy in `D:\api-anything` was
not synced with this change.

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

## Next fixes (not applied yet)

1. Gate the bare leading site-name rule on a shopping/site cue in the rest of the task (cheapest,
   price, under, size, buy, cart, for sale) so "trip to paris", "apple pie recipe", "target
   practice" and "steam iron" stay Google tasks. Decide whether "amazon diesel heater" (no cue)
   should count; the cue gate alone would leave it to Google.
2. Make a page reached by a `site-pick:` navigate count as the picked/detail page in the planner
   (so steps 12 and 13 never search away from it), and add a test with `/itm/123456`.
3. Move the `withinMiles` skip ahead of `catalog.call` (in `findPick`); drop it from the cache key
   and from `pickFromResult`.
4. Give failed picks a short TTL (or do not cache failures forever).
5. In the size-unavailable back choice, ignore `site-pick:` navigate entries so the run goes back
   to the previous page, then to the site results page (`site-search:`) and tries other results.
6. Add tests for 1, 2 and 5; mention the leading-name rule and the remembered failure in
   `docs/PILOT.md`.
7. Then sync to `D:\api-anything`, rebuild, restart the server and run the Chrome flow live.
