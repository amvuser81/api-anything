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
   20 seconds, the task sets a distance limit, or the site has no such operation. With no
   named site, or when the site has no usable control, it uses Google search. Site-restricted
   Google queries (`site:domain …`) are the fallback when a named site does not open directly.
3. The page snapshot is compared against the task: search fields are filled, result lists are
   ranked (cheapest, distance limit, query relevance, sponsored results last), product pages select
   the requested size, and informational searches ask which result to open.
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

- The direct jump to an item needs a site spec with a read-only search operation that returns
  item links. Amazon's bundled `search` operation does; eBay has no spec bundled or in the
  registry, and Facebook's shared spec covers only the Ad Library (not Marketplace), so those
  tasks use the site's own search page. The call runs in api-anything's own session, not your
  Chrome tab, so results that depend on your login or location can differ.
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
