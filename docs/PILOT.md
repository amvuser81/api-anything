# Browser pilot and Chrome operator

`api-anything browser` runs browser automation in a visible browser. There are two modes:

- **Chrome extension (recommended):** `api-anything browser --extension` starts a local server and
  the **api-anything Browser Operator** extension works in your own Chrome tab. You speak or type
  in the Chrome side panel and watch each step on the real page.
- **Standalone pilot (legacy window):** `api-anything browser` opens its own control panel and
  Playwright window. It is documented under [Standalone pilot](#standalone-pilot-legacy-window)
  below.

Both are deterministic and logic-based: no AI model is called. api-anything's catalog and site
specs supply site context and search URLs.

## Chrome extension mode

```sh
api-anything browser --extension
```

The command starts a server on `http://127.0.0.1:8790` (or the next free port with `--port`), prints
one JSON line, and opens the help page unless `--no-open` is passed:

```json
{"ok":true,"mode":"extension","url":"http://127.0.0.1:8790/extension","address":"http://127.0.0.1:8790","port":8790,"extensionPath":"C:\\api-anything\\extension","extensionId":"nbhbcnjgkopbjbdcengeljinjeggoecp"}
```

### Load the extension once

1. Open `chrome://extensions` in Chrome and turn on **Developer mode**.
2. Choose **Load unpacked** and select the `extension` folder printed as `extensionPath` (also shown
   on the help page, with a **Copy extension folder path** button).
3. Pin **api-anything Browser Operator**. Open any normal website tab in your own Chrome, then
   click the extension icon to open the side panel. If the side panel does not open on click,
   right-click the icon and choose **Open side panel**.
4. The side panel pairs with the running server automatically. Click **🎤 Speak** or type a task
   and press **Start**.

The extension manifest has a fixed public `key`, so its origin is always
`chrome-extension://nbhbcnjgkopbjbdcengeljinjeggoecp`. The server pairs only with that origin and
returns a per-run bearer token; every other `/api/agent` call needs that token. OCR and pairing
details are in the side panel's **⚙ Settings**, which also lets you change the server address.

### What you see

- **Side panel:** status badge, spoken and typed task box, example chips, question buttons, a
  result card, a live activity log, an OCR status pill, a mute toggle, and a red **Emergency Stop**
  button fixed at the bottom.
- **On the page:** a small status card at the lower left with its own **STOP** button, a blue
  highlight around the control about to be clicked, and a small “Clicking: …” label. The page
  visibly scrolls and clicks as the agent works.
- **Voice:** Chrome's Web Speech API (`SpeechRecognition`) listens while **🎤 Speak** is on. Final
  phrases start tasks or answer questions. “Stop”, “stop automation”, “emergency stop” and similar
  short phrases stop immediately, even while a task is running. Spoken replies use
  `speechSynthesis`; mute them in settings. Chrome cannot show its microphone permission prompt
  inside the side panel, so the first **🎤 Speak** click opens a small **Allow microphone** window.
  Click **Allow microphone** there, approve Chrome's prompt, and listening starts. If speech
  recognition is not available in your Chrome, typing still works.

### How a task runs

1. The side panel sends the task, a safe snapshot of the active tab (labels, roles, geometry and
   visible text; never field values), and the run history to `POST /api/agent/plan`.
2. The server resolves a named site through api-anything's catalog and read-only search
   operations. When the site has such an operation, the server calls it through api-anything,
   once per site and query, and opens the item it picks directly in the tab: the best match for
   the task, lowest price first. It opens the site's results URL instead when the operation
   returns no usable item (a title and a link on the site), the call fails or takes more than
   20 seconds, the task sets a distance limit, or the site has no such operation. A failed or
   empty answer is remembered for 60 seconds and then tried again. With no named site, or when
   the site has no usable control, it uses Google search. Site-restricted Google queries
   (`site:domain …`) are the fallback when a named site does not open directly. A bare site name
   at the start of a task (`youtube cookie`, `ebay cars`, `amazon cheapest diesel heater`)
   counts as the site for every catalog site except those whose name is an ordinary word (trip,
   steam, apple, target, booking, archive, kiwi, lever, greenhouse, commons, crates, workday,
   bing, guardian, meetup), which their spec flags `genericName`: "trip to paris" and "steam
   iron under $30" stay web searches, while "go to trip.com" or any domain still resolves the
   site. A plain `{site} {query}` task stops on the site's results page: `youtube cookie` shows
   YouTube results for cookies and `ebay cars` shows eBay results for cars, even when the tab is
   on a matching video page or a Google result for the site. `search <site> for <query>` names
   the site too. A command makes the task open one item or video: `find` or `search` verbs, `buy`
   or cart, a price, size or distance limit, or a `play`/`watch` command at the end of the task
   (`youtube cookie play`, `youtube horses play`, "go to youtube and search for cars then play me
   a video") or before the query (`play youtube cookie`, `youtube play cookie`, "go to youtube
   and play cars", "play horses on youtube"). `play` inside a word (`playstation`, `replay`) is
   never a command, and without a named site (`cats play`) it stays a query. When the
   api-anything answer has an id but no link (YouTube's `search` returns video ids), the server
   fills the site's single-id read trigger (YouTube's `watch?v={videoId}`) and opens that watch
   URL directly; YouTube autoplays on its watch page, and the result card says `Playing “…”`.
3. The page snapshot is compared against the task: search fields are filled, result lists are
   ranked (cheapest, distance limit, query relevance, sponsored results last), product pages select
   the requested size, and informational searches ask which result to open. On a results page,
   matching item or video links on the same host are kept with priced cards: navigation, channel
   and profile links are skipped, item links come first, prices are compared only when most
   candidates show one, and a title that does not contain the typed words (a typo) falls back to
   the first item link in page order. On a results page reached by the site's own search URLs the
   agent never refills the search form or runs the Google `site:` fallback; with no usable link
   it stops and leaves the page open. A page reached by the direct jump counts as the item page
   on any URL path, so the agent never searches away from it and reports the pick's price. When a
   task starts or continues on a page of the named site that does not answer its query (for
   example a YouTube watch page for another video), the planner opens the pick directly or goes
   to the site's results URL for the query instead of stopping on that page.
4. Before every click, the extension scrolls the target into view, takes a screenshot and sends it to `POST /api/agent/verify`.
   The server crops the target and checks it with **two OCR passes** (full page and cropped target)
   plus the element's **accessibility name**:
   - all agree: the click runs with a visible highlight;
   - OCR and accessibility disagree: **the click is blocked** and the task stops;
   - OCR is unavailable (non-Windows host, or OCR error): the click falls back to the
     accessibility check only, and the side panel shows an “OCR off” notice and the reason.
5. A wrong or missing control, login wall, security check, or payment page becomes a question or a
   safe stop. A step that already ran is never sent twice: action keys are kept in the extension
   and repeated keys are skipped.

### Safety

- It never types passwords or card numbers. The content script refuses password and payment
  fields, and the planner pauses at sign-in and payment so you finish those in Chrome yourself.
- Adding to a cart asks for confirmation first, then clicks the cart button at most once. It never
  continues to checkout unless the task asks for checkout.
- Any final purchase button (`Buy Now`, `Place your order`, `Pay now`, and similar) always asks
  for explicit confirmation, is clicked at most once, and a final click is never repeated. If OCR
  and accessibility disagree on the final button, nothing is ordered.
- The server binds to `127.0.0.1` only. It refuses foreign `Host` and `Origin` headers. Snapshots
  carry whether a field is filled, never its value. Saved guides and logs hold no secrets.
- Website terms and final purchase decisions remain yours.

### OCR engines

- **Windows:** uses the built-in `Windows.Media.Ocr` engine through PowerShell. It is local and
  offline; screenshots never leave the machine. The status pill reads **OCR ready**.
- **Other systems:** no OCR engine is bundled. The status pill reads **OCR off**, the settings panel
  explains the fallback, and clicks use the accessibility label only. The extension and server
  still work.

### Limits

- The direct jump to an item needs a site spec with a read-only search operation. Amazon's
  bundled `search` operation returns item links; YouTube's returns video ids, which the planner
  turns into a watch URL with the bundled `getVideo` trigger. A bundled `ebay` spec supplies the
  search trigger URL (`https://www.ebay.com/sch/i.html?_nkw={q}`). eBay answers automated requests
  from this machine with HTTP 403, so the first `ebay find …` task waits while the api-anything
  call fails (about 15 seconds) and then opens the results URL in Chrome, where the planner
  opens the best matching item, and `ebay cars` skips the call and opens the results URL at once.
  Facebook's shared spec covers only the Ad Library (not Marketplace), so those tasks use the
  site's own search page. The planner does not press the video's play button and cannot confirm
  playback; it relies on the watch page's own autoplay and reports `Playing “…”` for the video
  page it opened. The call runs in api-anything's own session, not your Chrome tab, so results
  that depend on your login or location can differ.
- The planner uses generic page heuristics. Very custom widgets, unusual result cards,
  multi-step booking flows, or sites that hide prices behind region dialogs may need you to
  finish in the visible tab.
- CAPTCHAs and bot challenges are not solved or ticked by the agent. When one appears the agent
  pauses and waits while you clear it yourself in Chrome; it notices when the check is gone and
  continues automatically, or you can choose “I cleared it”.
- The planner handles common English phrasings; an unmatched phrase produces a clear stop or a
  question rather than an invented action.
- `--headless` and `--origin` are standalone-pilot flags and are ignored in extension mode.

## Standalone pilot (legacy window)

`api-anything browser` (without `--extension`) opens a local control panel and its own visible
Playwright window with a persistent profile (`~/.api-anything/pilot-profile`). It supports flight
and hotel searches, uses installed site specs and read-only operations, saves a small page guide
on first use (`~/.api-anything/pilot/guides/<site>-<hash>.json`), and asks multiple-choice
questions for missing details or airline/result choices. It pauses for sign-in and payment, asks
before final purchases, and has the same emergency stop behavior in its panel and window.

```sh
npx -y api-anything browser
```

Flags: `--port <n>` (default `8790`; `0` picks a free port), `--no-open`, `--headless`
(sign-in prompts are then hard to complete), `--origin <city|airport>` (what “here” means in a
flight request). The panel URL carries its per-run token in the fragment.

Example requests: “Book me 2 plane tickets to Miami Florida”, “Go to Priceline and book the
cheapest flight from here to Miami Florida on December 14th 2027”, “Find the fastest flight with
Delta from SFO to JFK on 2027-01-05 for 3 passengers”.

Its panel binds to `127.0.0.1` only, requires the bearer token on `/api` requests, refuses
password and card fields, and only calls read-only operations from specs. The standalone window
remains available for compatibility; the extension mode is the intended path for everyday tasks
in your own Chrome.
