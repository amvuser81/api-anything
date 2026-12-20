/**
 * Self-contained control panel for the browser pilot. It has no external assets and renders every
 * server value with textContent. The token arrives in the URL fragment, moves to sessionStorage and
 * is removed from the address bar; every API call carries it as a bearer header.
 */
import { STOP_MATCHER_JS } from "./pilot-parse.js";

export const PILOT_UI_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Browser pilot · api-anything</title>
<style>
  :root { color-scheme: light; --ink:#172033; --muted:#5c6880; --line:#d8deea; --bg:#f2f5f9; --card:#ffffff; --accent:#1f5fd1; --accent-ink:#ffffff; --danger:#c81e1e; --danger-dark:#991515; --ok:#146c43; --warn:#8a5a00; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--ink); font:16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; padding-bottom:118px; }
  h1 { font-size:1.45rem; margin:0; letter-spacing:-0.01em; }
  h2 { font-size:1.15rem; margin:0.2rem 0 0.6rem; line-height:1.35; }
  p { margin:0.35rem 0; }
  button { font:inherit; cursor:pointer; border-radius:10px; border:1px solid var(--line); background:#fff; color:var(--ink); padding:0.65rem 0.95rem; }
  button:hover:not(:disabled) { border-color:#a9b6cc; }
  button:focus-visible, input:focus-visible, a:focus-visible { outline:3px solid #8fb3ff; outline-offset:2px; }
  button:disabled { opacity:0.55; cursor:not-allowed; }
  input[type=text] { font:inherit; width:100%; padding:0.75rem 0.85rem; border:1px solid #b8c3d6; border-radius:10px; background:#fff; color:var(--ink); min-width:0; }
  .wrap { max-width:860px; margin:0 auto; padding:1.1rem 1rem 0; }
  .top { display:flex; flex-direction:column; gap:0.15rem; margin-bottom:0.9rem; }
  .brand { display:flex; align-items:center; gap:0.6rem; }
  .dot { width:12px; height:12px; border-radius:50%; background:#94a3b8; flex:none; }
  .dot.running { background:#1f5fd1; animation:pulse 1.2s infinite ease-in-out; }
  .dot.waiting, .dot.needs_login { background:#d97706; }
  .dot.done { background:var(--ok); }
  .dot.stopped, .dot.error { background:var(--danger); }
  @keyframes pulse { 0%,100% { opacity:1; } 50% { opacity:0.35; } }
  .sub, .muted { color:var(--muted); }
  .small { font-size:0.86rem; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:1rem; margin-bottom:0.85rem; box-shadow:0 1px 2px rgba(15,23,42,0.04); }
  .row { display:flex; align-items:center; gap:0.65rem; flex-wrap:wrap; }
  .between { justify-content:space-between; }
  .badge { display:inline-block; padding:0.18rem 0.6rem; border-radius:999px; font-size:0.78rem; font-weight:700; text-transform:uppercase; letter-spacing:0.04em; background:#e8edf6; color:#33415c; }
  .badge.status-running { background:#e3edff; color:#1746a2; }
  .badge.status-waiting, .badge.status-needs_login { background:#fff1d6; color:#7a4a00; }
  .badge.status-done { background:#dff5e8; color:#105c38; }
  .badge.status-stopped, .badge.status-error { background:#fde4e4; color:#9b1616; }
  .eyebrow { font-size:0.76rem; font-weight:700; letter-spacing:0.07em; text-transform:uppercase; color:var(--muted); display:block; margin-bottom:0.25rem; }
  .chips { display:flex; flex-wrap:wrap; gap:0.4rem; margin-top:0.6rem; }
  .chip { background:#eef2f9; border:1px solid #dbe3f0; border-radius:999px; padding:0.18rem 0.6rem; font-size:0.82rem; }
  .question { border-width:2px; border-color:#9db8ea; }
  .question.final { border-color:#e3a008; background:#fffdf5; }
  .question.login { border-color:#e3a008; background:#fffdf5; }
  .options { display:flex; flex-direction:column; gap:0.55rem; margin-top:0.75rem; }
  .option { text-align:left; width:100%; display:flex; flex-direction:column; gap:0.15rem; padding:0.75rem 0.9rem; }
  .option .option-desc { color:var(--muted); font-size:0.86rem; }
  .option-confirm { background:#146c43; border-color:#146c43; color:#fff; font-weight:700; }
  .option-confirm:hover:not(:disabled) { background:#0f5635; border-color:#0f5635; }
  .option-confirm .option-desc { color:#d7f0e1; }
  .option-stop { border-color:#e5b4b4; color:#8f1818; background:#fff8f8; }
  .primary { background:var(--accent); border-color:var(--accent); color:var(--accent-ink); font-weight:700; }
  .primary:hover:not(:disabled) { background:#184daf; border-color:#184daf; }
  .login { font-size:1.05rem; padding:0.8rem 1.2rem; margin-top:0.7rem; background:#146c43; border-color:#146c43; }
  .login:hover:not(:disabled) { background:#0f5635; border-color:#0f5635; }
  .task-row { display:flex; gap:0.5rem; flex-wrap:wrap; }
  .task-row input { flex:1 1 280px; }
  .task-row button { flex:0 0 auto; }
  .mic[aria-pressed=true] { background:#fde4e4; border-color:#f0a6a6; color:#8f1818; font-weight:700; }
  .answer-form { display:flex; gap:0.5rem; margin-top:0.7rem; flex-wrap:wrap; }
  .answer-form input { flex:1 1 220px; }
  .notice { background:#fde4e4; color:#8f1818; border:1px solid #f0b4b4; border-radius:10px; padding:0.65rem 0.85rem; margin-bottom:0.85rem; white-space:pre-wrap; }
  .auth-error { background:#fff3cd; color:#5f4200; border-color:#e7c66b; }
  .result { border-color:#9ad0b3; background:#f6fdf9; }
  .result a { color:var(--accent); font-weight:600; }
  .events { list-style:none; margin:0.45rem 0 0; padding:0; max-height:380px; overflow-y:auto; display:flex; flex-direction:column; gap:0.35rem; }
  .event { display:flex; gap:0.55rem; padding:0.45rem 0.6rem; border-radius:9px; background:#f6f8fc; font-size:0.92rem; }
  .event .t { flex:none; color:var(--muted); font-variant-numeric:tabular-nums; font-size:0.8rem; padding-top:0.12rem; }
  .event .x { white-space:pre-wrap; overflow-wrap:anywhere; }
  .event-user { background:#e8f0ff; }
  .event-action { background:#f1f4f9; }
  .event-question, .event-login { background:#fff5dc; }
  .event-error, .event-stopped { background:#fde7e7; color:#7f1414; }
  .event-result, .event-done { background:#e3f6eb; color:#0e5534; }
  .stop-bar { position:fixed; left:0; right:0; bottom:0; z-index:1000; background:rgba(255,255,255,0.94); border-top:2px solid #e5b4b4; padding:0.65rem 1rem calc(0.65rem + env(safe-area-inset-bottom)); backdrop-filter:blur(4px); }
  .stop { display:block; width:100%; max-width:860px; margin:0 auto; min-height:62px; background:var(--danger); border:2px solid var(--danger-dark); color:#fff; font-size:1.12rem; font-weight:800; letter-spacing:0.04em; border-radius:12px; box-shadow:0 4px 12px rgba(200,30,30,0.28); }
  .stop:hover:not(:disabled) { background:var(--danger-dark); border-color:#7a1010; }
  [hidden] { display:none !important; }
  @media (max-width: 560px) { .wrap { padding:0.8rem 0.65rem 0; } .card { padding:0.85rem; } .task-row button { flex:1 1 auto; } }
</style>
</head>
<body>
<div class="wrap">
  <header class="top">
    <div class="brand"><span id="status-dot" class="dot"></span><h1>Browser pilot</h1></div>
    <p class="sub small">api-anything plans the clicks. Logic only — no AI model.</p>
  </header>

  <section id="auth-error" class="card notice auth-error" hidden></section>
  <div id="notice" class="notice" role="alert" hidden></div>

  <section class="card" aria-live="polite">
    <div class="row between">
      <span id="status-badge" class="badge">idle</span>
      <span id="status-text" class="muted">Loading…</span>
    </div>
    <div id="intent" class="chips"></div>
    <p id="context-line" class="muted small"></p>
  </section>

  <section id="question-card" class="card question" hidden>
    <span id="question-kind" class="eyebrow"></span>
    <h2 id="question-prompt"></h2>
    <p id="question-hint" class="muted small" hidden></p>
    <div id="question-options" class="options"></div>
    <form id="text-answer-form" class="answer-form" hidden>
      <input id="text-answer" type="text" autocomplete="off" maxlength="500" aria-label="Your answer">
      <button type="submit" class="primary">Send answer</button>
    </form>
    <button id="login-button" type="button" class="primary login" hidden>I have logged in</button>
  </section>

  <section class="card">
    <form id="task-form">
      <label for="task-input" class="eyebrow">What should I do?</label>
      <div class="task-row">
        <input id="task-input" type="text" autocomplete="off" maxlength="4000" placeholder="Book me 2 plane tickets to Miami Florida">
        <button type="submit" class="primary" id="start-button">Start</button>
        <button type="button" class="mic" id="mic-button" aria-pressed="false">Speak</button>
      </div>
      <p id="voice-status" class="muted small" aria-live="polite"></p>
      <p class="muted small">Example: “Go to Priceline and book the cheapest flight from here to Miami Florida on December 14th 2027.” Say or type “stop” at any time.</p>
    </form>
  </section>

  <section id="result-card" class="card result" hidden>
    <span class="eyebrow">Result</span>
    <p id="result-summary"></p>
    <a id="result-link" target="_blank" rel="noopener noreferrer" hidden>Open the page</a>
  </section>

  <section class="card">
    <span class="eyebrow">Activity</span>
    <ol id="events" class="events" aria-live="polite"></ol>
  </section>
</div>

<div class="stop-bar">
  <button id="stop-button" class="stop" type="button" aria-label="Emergency stop automation">■ EMERGENCY STOP</button>
</div>

<script>
(function () {
  "use strict";
  var token = "";
  var hash = location.hash || "";
  var match = /(?:^#|&)token=([^&]+)/.exec(hash);
  try {
    if (match) {
      token = decodeURIComponent(match[1]);
      sessionStorage.setItem("apiAnythingPilotToken", token);
    } else {
      token = sessionStorage.getItem("apiAnythingPilotToken") || "";
    }
    if (match) history.replaceState(null, "", location.pathname + location.search);
  } catch (e) {
    token = match ? match[1] : "";
  }

  var $ = function (id) { return document.getElementById(id); };
  var isStopPhrase = ${STOP_MATCHER_JS};
  var latest = null;
  var currentQuestionKey = "";
  var lastEventsKey = "";
  var pollTimer = null;
  var answeringFor = "";
  var pauseVoice = function () {};

  function showAuthError(message) {
    var el = $("auth-error");
    el.textContent = message;
    el.hidden = false;
  }
  function showNotice(message) {
    var el = $("notice");
    el.textContent = message || "";
    el.hidden = !message;
  }
  function clearNotice() { showNotice(""); }
  function reportError(e) {
    showNotice(e.message);
    if (e.status === 401) showAuthError("The control token is missing or no longer valid. Reopen the panel from the printed address.");
  }

  function api(path, body) {
    var opts = { method: body === undefined ? "GET" : "POST", headers: { "Authorization": "Bearer " + token }, cache: "no-store" };
    if (body !== undefined) {
      opts.headers["content-type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    return fetch(path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok || data.ok === false) {
          var err = new Error(data.error || ("Request failed (" + res.status + ")"));
          err.status = res.status;
          throw err;
        }
        return data;
      });
    });
  }

  function addChip(parent, text) {
    var span = document.createElement("span");
    span.className = "chip";
    span.textContent = text;
    parent.appendChild(span);
  }

  function applyState(state) {
    if (!state) return;
    latest = state;
    var status = state.status || "idle";
    var badge = $("status-badge");
    badge.textContent = status.replace("_", " ");
    badge.className = "badge status-" + status;
    $("status-dot").className = "dot " + status;
    $("status-text").textContent = state.statusText || "";

    var chips = $("intent");
    chips.textContent = "";
    var intent = state.intent || null;
    if (intent) {
      if (intent.kind && intent.kind !== "generic") addChip(chips, intent.kind);
      if (intent.action && intent.action !== "unknown") addChip(chips, intent.action);
      if (intent.from) addChip(chips, "from " + intent.from);
      if (intent.to) addChip(chips, "to " + intent.to);
      if (intent.date) addChip(chips, "on " + intent.date);
      if (intent.returnDate) addChip(chips, "return " + intent.returnDate);
      if (intent.passengers) addChip(chips, intent.passengers + (intent.passengers === 1 ? " ticket" : " tickets"));
      if (intent.airline) addChip(chips, "airline: " + intent.airline);
      if (intent.preference) addChip(chips, intent.preference);
    }
    if (state.site || state.siteTitle) addChip(chips, "site: " + (state.siteTitle || state.site));

    var contextParts = [];
    if (state.context && state.context.source === "api") {
      var ops = state.context.operations || [];
      contextParts.push("api-anything read operations: " + (ops.length ? ops.join(", ") : "none"));
    } else if (state.context && state.context.source === "guide") {
      contextParts.push("No installed api-anything spec for this site: using a page guide learned on first use.");
    }
    if (state.learnedSites && state.learnedSites.length) contextParts.push("Learned guide: " + state.learnedSites.join(", "));
    if (state.url) contextParts.push("Page: " + state.url);
    $("context-line").textContent = contextParts.join(" · ");

    var resultCard = $("result-card");
    if (state.result) {
      resultCard.hidden = false;
      $("result-summary").textContent = state.result.summary || "";
      var link = $("result-link");
      if (state.result.url && /^https?:\\/\\//i.test(state.result.url)) {
        link.href = state.result.url;
        link.hidden = false;
      } else {
        link.hidden = true;
        link.removeAttribute("href");
      }
    } else {
      resultCard.hidden = true;
    }

    var events = state.events || [];
    var last = events.length ? events[events.length - 1] : null;
    var eventsKey = (state.id || "") + "|" + events.length + "|" + (last ? last.seq : 0);
    if (eventsKey !== lastEventsKey) {
      lastEventsKey = eventsKey;
      var list = $("events");
      list.textContent = "";
      events.forEach(function (ev) {
        var li = document.createElement("li");
        li.className = "event event-" + ev.type;
        var time = document.createElement("span");
        time.className = "t";
        try { time.textContent = new Date(ev.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }); }
        catch (e) { time.textContent = ""; }
        var text = document.createElement("span");
        text.className = "x";
        text.textContent = ev.text;
        li.appendChild(time);
        li.appendChild(text);
        list.appendChild(li);
      });
      list.scrollTop = list.scrollHeight;
    }

    renderQuestion(state.question || null);
  }

  function disableOptions() {
    var buttons = $("question-options").querySelectorAll("button");
    for (var i = 0; i < buttons.length; i++) buttons[i].disabled = true;
  }

  function renderQuestion(q) {
    var card = $("question-card");
    if (!q) {
      card.hidden = true;
      currentQuestionKey = "";
      answeringFor = "";
      return;
    }
    var key = q.id + "|" + q.kind;
    if (key === currentQuestionKey) return;
    currentQuestionKey = key;
    answeringFor = "";
    card.hidden = false;
    card.className = "card question" + (q.kind === "purchase" || q.kind === "payment" ? " final" : q.kind === "login" ? " login" : "");
    $("question-kind").textContent =
      q.kind === "login" ? "Sign in needed" :
      q.kind === "purchase" ? "Final confirmation" :
      q.kind === "payment" ? "Payment" :
      q.kind === "text" ? "Your answer" : "Choose one";
    $("question-prompt").textContent = q.prompt || "";
    var hint = $("question-hint");
    hint.textContent = q.hint || "";
    hint.hidden = !q.hint;

    var optionsEl = $("question-options");
    optionsEl.textContent = "";
    var textForm = $("text-answer-form");
    var textInput = $("text-answer");
    var loginBtn = $("login-button");
    textForm.hidden = true;
    loginBtn.hidden = true;
    loginBtn.onclick = null;

    if (q.kind === "text") {
      textForm.hidden = false;
      textInput.value = "";
      textInput.placeholder = q.placeholder || "Type your answer";
      setTimeout(function () { textInput.focus(); }, 0);
    } else if (q.kind === "login") {
      loginBtn.hidden = false;
      loginBtn.disabled = false;
      loginBtn.onclick = function () {
        if (answeringFor === q.id) return;
        answeringFor = q.id;
        loginBtn.disabled = true;
        clearNotice();
        api("/api/login", { questionId: q.id }).then(function (d) {
          if (d.state) applyState(d.state);
        }).catch(function (e) {
          loginBtn.disabled = false;
          answeringFor = "";
          reportError(e);
        });
      };
    } else {
      (q.options || []).forEach(function (opt) {
        var b = document.createElement("button");
        b.type = "button";
        b.className = "option";
        var isStop = /^stop\\b/i.test(opt.label || "") || opt.id === "stop";
        if (isStop) b.className += " option-stop";
        else if (q.kind === "purchase" || q.kind === "payment") b.className += " option-confirm";
        var label = document.createElement("span");
        label.className = "option-label";
        label.textContent = opt.label || opt.id;
        b.appendChild(label);
        if (opt.description) {
          var desc = document.createElement("span");
          desc.className = "option-desc";
          desc.textContent = opt.description;
          b.appendChild(desc);
        }
        b.addEventListener("click", function () {
          if (answeringFor === q.id) return;
          answeringFor = q.id;
          disableOptions();
          clearNotice();
          api("/api/answer", { questionId: q.id, optionId: opt.id }).then(function (d) {
            if (d.state) applyState(d.state);
          }).catch(function (e) {
            answeringFor = "";
            var buttons = $("question-options").querySelectorAll("button");
            for (var j = 0; j < buttons.length; j++) buttons[j].disabled = false;
            reportError(e);
          });
        });
        optionsEl.appendChild(b);
      });
    }
  }

  var stoppingRequest = false;
  function emergencyStop(source, reason) {
    if (stoppingRequest) return;
    stoppingRequest = true;
    pauseVoice();
    clearNotice();
    api("/api/stop", { source: source, reason: reason || "" }).then(function (d) {
      if (d.state) applyState(d.state);
    }).catch(function (e) {
      showNotice("The stop request failed: " + e.message + ". Use the browser window to close or stop the page.");
    }).then(function () { stoppingRequest = false; });
  }

  $("stop-button").addEventListener("click", function () {
    emergencyStop("button", "stop button");
  });

  $("task-form").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var input = $("task-input");
    var text = input.value.trim();
    if (!text) return;
    if (isStopPhrase(text)) {
      input.value = "";
      emergencyStop("api", "stop command");
      return;
    }
    clearNotice();
    api("/api/task", { text: text }).then(function (d) {
      input.value = "";
      if (d.state) applyState(d.state);
    }).catch(reportError);
  });

  $("text-answer-form").addEventListener("submit", function (ev) {
    ev.preventDefault();
    if (!latest || !latest.question) return;
    var q = latest.question;
    var input = $("text-answer");
    var text = input.value.trim();
    if (!text) return;
    if (answeringFor === q.id) return;
    answeringFor = q.id;
    clearNotice();
    api("/api/answer", { questionId: q.id, text: text }).then(function (d) {
      input.value = "";
      if (d.state) applyState(d.state);
    }).catch(function (e) {
      answeringFor = "";
      reportError(e);
    });
  });

  var SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  var mic = $("mic-button");
  var voiceStatus = $("voice-status");
  if (!SpeechRecognition) {
    mic.disabled = true;
    mic.textContent = "Mic unavailable";
    voiceStatus.textContent = "Voice input is not supported in this browser. Type your request instead.";
  } else {
    var recognition = new SpeechRecognition();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = navigator.language || "en-US";
    var listening = false;
    var manualStop = false;
    var restartTimer = null;

    var setListening = function (on) {
      listening = on;
      mic.setAttribute("aria-pressed", on ? "true" : "false");
      mic.textContent = on ? "Listening…" : "Speak";
    };
    pauseVoice = function () {
      manualStop = true;
      if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
      if (listening) { setListening(false); try { recognition.stop(); } catch (e) {} }
    };
    recognition.onstart = function () {
      voiceStatus.textContent = "Listening. Say your request, or say “stop”.";
    };
    recognition.onresult = function (ev) {
      var interim = "";
      var finalText = "";
      for (var i = ev.resultIndex; i < ev.results.length; i++) {
        var r = ev.results[i];
        var t = (r[0] && r[0].transcript ? r[0].transcript : "").trim();
        if (!t) continue;
        if (r.isFinal) finalText += (finalText ? " " : "") + t;
        else interim += (interim ? " " : "") + t;
      }
      if (interim) voiceStatus.textContent = "Heard: " + interim;
      if (!finalText) return;
      if (isStopPhrase(finalText)) {
        voiceStatus.textContent = "Heard: " + finalText + " — stopping.";
        manualStop = true;
        setListening(false);
        try { recognition.stop(); } catch (e) {}
        emergencyStop("voice", "stop command");
        return;
      }
      voiceStatus.textContent = "Heard: " + finalText + " — starting.";
      clearNotice();
      api("/api/task", { text: finalText, voice: true }).then(function (d) {
        if (d.state) applyState(d.state);
      }).catch(reportError);
    };
    recognition.onerror = function (ev) {
      if (ev.error === "no-speech" || ev.error === "aborted") return;
      if (ev.error === "not-allowed" || ev.error === "service-not-allowed") {
        voiceStatus.textContent = "Microphone permission was denied. Type your request instead.";
        manualStop = true;
        setListening(false);
      } else if (ev.error === "network") {
        voiceStatus.textContent = "Voice recognition needs a network connection. Type your request instead.";
      } else {
        voiceStatus.textContent = "Voice input error: " + ev.error + ". You can type instead.";
      }
    };
    recognition.onend = function () {
      if (listening && !manualStop) {
        restartTimer = setTimeout(function () {
          restartTimer = null;
          if (!listening || manualStop) return;
          try { recognition.start(); } catch (e) { setListening(false); }
        }, 350);
      } else {
        setListening(false);
      }
    };
    mic.addEventListener("click", function () {
      if (listening) {
        manualStop = true;
        if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
        setListening(false);
        try { recognition.stop(); } catch (e) {}
        voiceStatus.textContent = "Voice input paused.";
      } else {
        manualStop = false;
        clearNotice();
        try {
          recognition.start();
          setListening(true);
        } catch (e) {
          manualStop = true;
          setListening(false);
          voiceStatus.textContent = "Voice input could not start: " + e.message;
        }
      }
    });
  }

  if (!token) {
    showAuthError("No control token in this tab. Open the control panel from the address printed by “api-anything browser” (it ends with #token=…).");
    $("status-text").textContent = "Not connected";
  } else {
    (function poll() {
      api("/api/state").then(function (d) {
        if (d && d.state) applyState(d.state);
      }).catch(function (e) {
        if (e.status === 401) {
          showAuthError("The control token is missing or no longer valid. Reopen the panel from the printed address.");
          return;
        }
        if (!latest) $("status-text").textContent = "Cannot reach the control panel. Is api-anything browser still running?";
      }).then(function () {
        pollTimer = setTimeout(poll, 350);
      });
    })();
  }
})();
</script>
</body>
</html>
`;

export function pilotUiHtml(): string {
  return PILOT_UI_HTML;
}
