eBay search results. No account is needed.

- Only ebay.com is covered. Search is `GET /sch/i.html?_nkw=<keywords>`.
- The browser operator uses this spec's search trigger URL to open the results page in the user's
  own Chrome tab, then picks from the cards the page shows. It buys nothing.

## Maintainer notes

Verified on 2026-12-21 through the browser operator (page-context call in a normal Chrome tab):
`ebay find a chevy tahoe` parsed the search cards and opened a 2017 Chevrolet Tahoe listing
`/itm/147737818851` from the results page. Plain requests from this machine (curl, Node fetch,
headless Chrome) still get HTTP 403 ("Error Page | eBay"), so `api-anything call ebay search`
from a terminal and `api-anything verify ebay` remain unchecked and no check row is claimed.

The HTML recipe matches eBay's 2025-2026 search markup as seen live: cards are direct children
`li.s-card` of `ul.srp-results` (older pages: `li.s-item`), title is the first span of
`.s-card__title` (`.s-item__title` on older pages; the second span is the clipped "Opens in a new
window or tab" text), price is `.s-card__price` (`.s-item__price`), and the listing link is the
card's first `a[href*="/itm/"]`. Some search pages also carry two hidden "Shop on eBay"
template cards (`/itm/123456`) before the real results; they never match a task query. If the
recipe misses, the call reports drift or no items and the browser operator still opens the
trigger's results URL in Chrome, so the pilot's eBay search does not depend on the recipe.
