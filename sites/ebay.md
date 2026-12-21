eBay search results. No account is needed.

- Only ebay.com is covered. Search is `GET /sch/i.html?_nkw=<keywords>`.
- The browser operator uses this spec's search trigger URL to open the results page in the user's
  own Chrome tab, then picks from the cards the page shows. It buys nothing.

## Maintainer notes

Not verified live. On 2026-12-21 eBay answered automated requests from this machine with HTTP 403
("Error Page | eBay") for the home page and the search URL, over plain HTTP and headless Chrome
alike. `api-anything call ebay search "q=chevy tahoe"` and `api-anything verify ebay` could not be
checked against a live answer, and no check row is claimed for the op.

The HTML recipe follows eBay's 2025-2026 search markup as described in public scraper references:
cards are `li.s-card` (older pages: `li.s-item`), title `.s-card__title` (`.s-item__title`), price
`.s-card__price` (`.s-item__price`), and the listing link is the card's first `a[href*="/itm/"]`.
If the recipe misses, the call reports drift or no items and the browser operator still opens the
trigger's results URL in Chrome, so the pilot's eBay search does not depend on the recipe. Before
relying on the API operation or sharing it, run a call from a network eBay answers and fix the
selectors or add a `checks` row if needed.
