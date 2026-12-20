/* Side panel: voice/text input, agent loop, OCR verification display, answers, and emergency stop. */
(() => {
  "use strict";

  const DEFAULT_SERVER = "http://127.0.0.1:8790";
  const MAX_STEPS = 45;
  const STOP_RE =
    /^(?:please )?(?:stop|stop now|stop automation|stop the automation|emergency stop|abort|abort automation|cancel automation|halt)(?: (?:please|now|automation|the automation|everything|immediately))*$/;
  const $ = (id) => document.getElementById(id);

  const connPill = $("conn-pill");
  const settingsToggle = $("settings-toggle");
  const settingsPanel = $("settings");
  const serverInput = $("server-input");
  const saveServerButton = $("save-server-button");
  const reconnectButton = $("reconnect-button");
  const settingsNote = $("settings-note");
  const muteToggle = $("mute-toggle");
  const ocrStatusLine = $("ocr-status-line");
  const statusBadge = $("status-badge");
  const statusText = $("status-text");
  const taskTextEl = $("task-text");
  const voiceStatus = $("voice-status");
  const voiceToggle = $("voice-toggle");
  const taskInput = $("task-input");
  const startButton = $("start-button");
  const stopTop = $("stop-top");
  const questionCard = $("question-card");
  const questionKind = $("question-kind");
  const questionPrompt = $("question-prompt");
  const questionOptions = $("question-options");
  const questionHint = $("question-hint");
  const resultCard = $("result-card");
  const resultSummary = $("result-summary");
  const ocrPill = $("ocr-pill");
  const eventsEl = $("events");
  const stopButton = $("stop-button");

  let server = DEFAULT_SERVER;
  let token = "";
  let muted = false;
  let connKind = "";
  let running = false;
  let runSeq = 0;
  let waiting = null; // { question, resolve, url }
  let history = [];
  let executedKeys = new Set();
  let taskText = "";
  let lastNote = "";
  let recognition = null;
  let listening = false;
  let manualStop = false;
  let restartTimer = null;
  let checkPollTimer = null;
  let checkPollBusy = false;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const clean = (value) => String(value == null ? "" : value).replace(/\s+/g, " ").trim();
  const norm = (value) => clean(value).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

  function hostOf(url) {
    try {
      return new URL(url).hostname.replace(/^www\./, "");
    } catch (_) {
      return "";
    }
  }

  function isStopPhrase(text) {
    const s = clean(text).toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
    return STOP_RE.test(s);
  }

  /* --------------------------------------------------------------- connection */

  function setConn(text, kind) {
    connKind = kind || "";
    connPill.textContent = text;
    connPill.className = "pill" + (kind ? " " + kind : "");
  }

  function applyHealth(data) {
    setConn("Connected", "ok");
    const ocr = (data && data.ocr) || {};
    const available = Boolean(ocr.available);
    ocrPill.textContent = available ? "OCR ready" : "OCR off";
    ocrPill.className = "mini-pill " + (available ? "ok" : "warn");
    const detail = ocr.detail || (available ? "OCR is ready." : "OCR is not available; clicks use accessibility only.");
    ocrStatusLine.textContent = detail;
    settingsNote.textContent = "Paired with " + server + ". OCR: " + detail;
  }

  async function rawApi(path, body) {
    const headers = {};
    if (token) headers.Authorization = "Bearer " + token;
    const init = { method: body === undefined ? "GET" : "POST", headers, cache: "no-store" };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await fetch(server + path, init);
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      const err = new Error(data.error || "Request failed (" + res.status + ")");
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async function tryPair(base) {
    const res = await fetch(base + "/api/pair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client: "api-anything-browser-operator" }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok || !data.token) throw new Error(data.error || "Pairing failed (" + res.status + ")");
    server = base;
    token = data.token;
    serverInput.value = server;
    await chrome.storage.local.set({ aaServer: server, aaToken: token });
    return data;
  }

  async function connect() {
    setConn("Connecting…", "wait");
    let lastError = null;
    if (token) {
      try {
        return await rawApi("/api/agent/health");
      } catch (error) {
        if (error.status !== 401 && error.status !== 403) lastError = error;
        token = "";
        await chrome.storage.local.remove("aaToken");
      }
    }
    const bases = [server];
    try {
      const parsed = new URL(server);
      if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") {
        for (let port = 8790; port <= 8799; port += 1) {
          const base = "http://127.0.0.1:" + port;
          if (!bases.includes(base)) bases.push(base);
        }
      }
    } catch (_) {
      // invalid server text is reported below
    }
    for (const base of bases) {
      try {
        return await tryPair(base);
      } catch (error) {
        lastError = error;
      }
    }
    setConn("Start server", "bad");
    throw lastError || new Error("Cannot reach the local operator server.");
  }

  async function api(path, body) {
    try {
      return await rawApi(path, body);
    } catch (error) {
      if (error.status === 401) {
        token = "";
        await chrome.storage.local.remove("aaToken");
        const health = await connect();
        applyHealth(health);
        return await rawApi(path, body);
      }
      throw error;
    }
  }

  /* --------------------------------------------------------------------- UI */

  function setStatus(kind, text) {
    const label =
      kind === "idle"
        ? "IDLE"
        : kind === "needs_login"
          ? "SIGN IN"
          : kind === "running"
            ? "RUNNING"
            : kind === "waiting"
              ? "WAITING"
              : kind === "done"
                ? "DONE"
                : kind === "stopped"
                  ? "STOPPED"
                  : kind === "error"
                    ? "ERROR"
                    : String(kind).toUpperCase();
    statusBadge.textContent = label;
    statusBadge.className = "badge " + kind;
    statusText.textContent = text || "";
  }

  function log(kind, text) {
    const li = document.createElement("li");
    li.className = "event " + kind;
    const t = document.createElement("span");
    t.className = "t";
    t.textContent = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const x = document.createElement("span");
    x.className = "x";
    x.textContent = text;
    li.appendChild(t);
    li.appendChild(x);
    eventsEl.appendChild(li);
    while (eventsEl.children.length > 180) eventsEl.removeChild(eventsEl.firstChild);
    eventsEl.scrollTop = eventsEl.scrollHeight;
  }

  function hideQuestion() {
    questionCard.hidden = true;
    questionOptions.textContent = "";
  }

  function showQuestion(question) {
    const kindLabel =
      question.kind === "login"
        ? "SIGN IN"
        : question.kind === "payment"
          ? "PAYMENT"
          : question.kind === "purchase"
            ? "FINAL CONFIRMATION"
            : question.kind === "confirm"
              ? "CONFIRM"
              : question.kind === "text"
                ? "ANSWER"
                : "CHOOSE";
    questionKind.textContent = kindLabel;
    questionPrompt.textContent = question.prompt;
    questionOptions.textContent = "";
    questionCard.className = "card question " + question.kind;
    questionCard.hidden = false;
    const options = Array.isArray(question.options) ? question.options : [];
    for (const option of options) {
      const btn = document.createElement("button");
      btn.type = "button";
      let cls = "option";
      if (option.id === "stop" || option.id === "cancel") cls += " option-stop";
      else if (question.kind === "confirm" || question.kind === "purchase" || option.id === "confirm") cls += " option-confirm";
      else if (question.kind === "login" || question.kind === "payment") cls += " option-login";
      btn.className = cls;
      const label = document.createElement("span");
      label.textContent = option.label;
      btn.appendChild(label);
      if (option.description) {
        const desc = document.createElement("span");
        desc.className = "option-desc";
        desc.textContent = option.description;
        btn.appendChild(desc);
      }
      btn.addEventListener("click", () => answerQuestion(option.id, undefined, option.label));
      questionOptions.appendChild(btn);
    }
    if (question.allowText && options.length === 0) {
      const input = document.createElement("input");
      input.type = "text";
      input.placeholder = question.placeholder || "Type your answer";
      const send = document.createElement("button");
      send.type = "button";
      send.className = "primary";
      send.textContent = "Send";
      send.addEventListener("click", () => {
        const value = clean(input.value);
        if (value) answerQuestion(null, value, value);
      });
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          const value = clean(input.value);
          if (value) answerQuestion(null, value, value);
        }
      });
      questionOptions.appendChild(input);
      questionOptions.appendChild(send);
    }
    questionHint.textContent =
      question.kind === "login"
        ? "Sign in in the Chrome tab first. I never type passwords."
        : question.kind === "payment"
          ? "Fill payment details yourself. I never type card numbers or security codes."
          : "Answer with the buttons or say your choice. Say “stop” to stop.";
  }

  function stopCheckPolling() {
    if (checkPollTimer) {
      clearInterval(checkPollTimer);
      checkPollTimer = null;
    }
    checkPollBusy = false;
  }

  // A security check stays a manual step: the user clears it in Chrome. While waiting, this only
  // reads the page; as soon as the check is gone the run continues without clicking the challenge.
  function startCheckPolling(w, tabId) {
    stopCheckPolling();
    if (typeof tabId !== "number") return;
    checkPollTimer = setInterval(async () => {
      if (waiting !== w || checkPollBusy || !running) return;
      checkPollBusy = true;
      try {
        let tab;
        try {
          tab = await chrome.tabs.get(tabId);
        } catch (_) {
          return;
        }
        if (typeof tab.windowId === "number") {
          const activeInWindow = await chrome.tabs.query({ active: true, windowId: tab.windowId });
          if (!activeInWindow.length || activeInWindow[0].id !== tabId) return;
        }
        if (!/^https?:\/\//i.test(tab.url || "")) return;
        const page = await observeTab(tab);
        if (waiting !== w || !running) return;
        const data = await api("/api/agent/plan", { task: taskText, page, history, probe: true });
        if (waiting !== w || !running) return;
        const next = data && data.decision;
        const stillCheck =
          next &&
          next.type === "question" &&
          typeof next.question.id === "string" &&
          next.question.id.startsWith("check:");
        if (!stillCheck) answerQuestion("cleared", undefined, "I cleared it", true);
      } catch (_) {
        // Keep waiting; the user can still answer with the buttons.
      } finally {
        checkPollBusy = false;
      }
    }, 1600);
  }

  function askQuestion(question, url, tabId) {
    return new Promise((resolve) => {
      const w = { question, resolve, url };
      waiting = w;
      showQuestion(question);
      const waitingText =
        question.kind === "login"
          ? "Waiting for you to sign in."
          : question.kind === "payment"
            ? "Waiting for payment details."
            : question.kind === "purchase"
              ? "Waiting for purchase confirmation."
              : question.kind === "confirm"
                ? "Waiting for your confirmation."
                : typeof question.id === "string" && question.id.startsWith("check:")
                  ? "Waiting for you to clear the security check."
                  : "Waiting for your answer.";
      setStatus(question.kind === "login" ? "needs_login" : "waiting", waitingText);
      if (typeof question.id === "string" && question.id.startsWith("check:")) startCheckPolling(w, tabId);
    });
  }

  function answerQuestion(optionId, text, label, auto) {
    const w = waiting;
    if (!w) return;
    stopCheckPolling();
    waiting = null;
    hideQuestion();
    log(auto ? "status" : "answer", auto ? "The security check is gone. Continuing." : "You: " + (label || text || optionId || ""));
    if (optionId === "stop") {
      history.push({ type: "answer", questionId: w.question.id, optionId: "stop", label: label || "Stop", url: w.url });
      running = false;
      runSeq += 1;
      stopSpeech();
      setStatus("stopped", "Stopped. Nothing was ordered.");
      log("stopped", "Stopped.");
      voiceSay("Stopped.");
      hudCurrent("stopped", "Stopped.", "Automation stopped.").catch(() => {});
      w.resolve();
      return;
    }
    history.push({
      type: "answer",
      questionId: w.question.id,
      ...(optionId !== null && optionId !== undefined ? { optionId } : {}),
      ...(text ? { text } : {}),
      ...(label ? { label } : {}),
      url: w.url,
    });
    setStatus("running", "Working…");
    w.resolve();
  }

  /* ------------------------------------------------------------------ voice */

  function stopSpeech() {
    try {
      if ("speechSynthesis" in window) window.speechSynthesis.cancel();
    } catch (_) {
      // ignore
    }
  }

  function voiceSay(text) {
    if (muted || !text) return;
    try {
      if (!("speechSynthesis" in window)) return;
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(String(text).slice(0, 420));
      utterance.lang = "en-US";
      utterance.rate = 1.04;
      window.speechSynthesis.speak(utterance);
    } catch (_) {
      // speech output is optional
    }
  }

  function setListening(on) {
    listening = Boolean(on);
    voiceToggle.setAttribute("aria-pressed", listening ? "true" : "false");
    voiceToggle.textContent = listening ? "🎙 Listening…" : "🎤 Speak";
    if (!listening) {
      if (restartTimer) {
        clearTimeout(restartTimer);
        restartTimer = null;
      }
    }
  }

  function ordinalIndex(text) {
    const map = { first: 1, "1": 1, one: 1, second: 2, "2": 2, two: 2, third: 3, "3": 3, three: 3, fourth: 4, "4": 4, four: 4, fifth: 5, "5": 5, five: 5, last: -1 };
    const words = norm(text).split(" ");
    for (let i = 0; i < words.length; i += 1) {
      if (Object.prototype.hasOwnProperty.call(map, words[i])) {
        if (words[i] === "one" && i > 0 && !/^(?:number|option|result|the)$/.test(words[i - 1])) continue;
        return map[words[i]];
      }
    }
    return 0;
  }

  function answerFromVoice(question, text) {
    const t = norm(text);
    const options = Array.isArray(question.options) ? question.options : [];
    const byId = (id) => {
      const o = options.find((item) => item.id === id);
      return o ? { optionId: o.id, text: undefined, label: o.label } : null;
    };
    const stopOpt = () => byId("stop") || byId("cancel") || (options[0] ? { optionId: "stop", text: undefined, label: "Stop" } : null);

    if (question.kind === "login") {
      if (/\b(?:logged in|signed in|i m in|im in|i am in|done|continue|ok|okay|yes|ready)\b/.test(t)) {
        const first = options[0];
        return first ? { optionId: first.id, text: undefined, label: first.label } : null;
      }
      return null;
    }
    if (question.kind === "payment") {
      if (/\b(?:stop|cancel|abort)\b/.test(t)) return stopOpt();
      if (/\b(?:finished|done|paid|ready|entered|complete|completed|continue|next)\b/.test(t)) {
        return byId("payment-done") || (options[0] ? { optionId: options[0].id, text: undefined, label: options[0].label } : null);
      }
      return null;
    }
    if (question.kind === "confirm" || question.kind === "purchase") {
      if (/\b(?:stop|cancel|no|don t|do not|abort|never mind|nevermind)\b/.test(t)) {
        const opt = options.find((o) => o.id === "cancel" || o.id === "stop");
        return opt ? { optionId: opt.id, text: undefined, label: opt.label } : stopOpt();
      }
      if (/\b(?:confirm|yes|yeah|yep|place order|buy|do it|add it|go ahead|proceed|ok|okay|sure|continue)\b/.test(t)) {
        const opt = options.find((o) => o.id === "confirm");
        return opt ? { optionId: opt.id, text: undefined, label: opt.label } : null;
      }
      return null;
    }
    if (question.kind === "choice") {
      const idx = ordinalIndex(text);
      if (idx === -1) return stopOpt();
      if (idx > 0 && idx <= options.length) {
        const opt = options[idx - 1];
        if (opt.id !== "stop") return { optionId: opt.id, text: undefined, label: opt.label };
      }
      if (/\b(?:stop|cancel|nothing|none)\b/.test(t)) return stopOpt();
      let best = null;
      let bestScore = 0;
      for (const opt of options) {
        if (opt.id === "stop") continue;
        const labelN = norm(opt.label);
        const descN = norm(opt.description || "");
        if (!labelN) continue;
        if (labelN === t || labelN.includes(t) || (t.length > 3 && t.includes(labelN))) return { optionId: opt.id, text: undefined, label: opt.label };
        const target = new Set((labelN + " " + descN).split(" ").filter((w) => w.length > 1));
        const words = t.split(" ").filter((w) => w.length > 1);
        if (!words.length) continue;
        let hit = 0;
        for (const w of words) if (target.has(w)) hit += 1;
        const score = hit / words.length;
        if (score > bestScore) {
          bestScore = score;
          best = opt;
        }
      }
      if (best && bestScore >= 0.5) return { optionId: best.id, text: undefined, label: best.label };
      return null;
    }
    return { optionId: null, text: text, label: text };
  }

  function handleVoiceCommand(text) {
    const heard = clean(text);
    if (!heard) return;
    if (isStopPhrase(heard)) {
      voiceStatus.textContent = "Heard: " + heard + " — stopping.";
      manualStop = true;
      setListening(false);
      try {
        if (recognition) recognition.stop();
      } catch (_) {
        // ignore
      }
      stopAutomation("voice", "stop command");
      return;
    }
    if (waiting) {
      const answer = answerFromVoice(waiting.question, heard);
      if (answer) answerQuestion(answer.optionId, answer.text, answer.label);
      else {
        voiceStatus.textContent = "Heard: " + heard + " — no matching option.";
        voiceSay("Please choose one of the options on the screen.");
      }
      return;
    }
    if (running) {
      voiceStatus.textContent = "Heard: " + heard + " — still working.";
      voiceSay("I am still working. Say stop to stop.");
      return;
    }
    voiceStatus.textContent = "Heard: " + heard + " — starting.";
    startTask(heard, true);
  }

  async function queryMicPermission() {
    try {
      if (!navigator.permissions || !navigator.permissions.query) return "unknown";
      const result = await navigator.permissions.query({ name: "microphone" });
      return result.state || "unknown";
    } catch (_) {
      return "unknown";
    }
  }

  async function openMicPermissionWindow() {
    const url = chrome.runtime.getURL("mic.html");
    try {
      await chrome.windows.create({ url, type: "popup", width: 470, height: 380, focused: true });
    } catch (_) {
      try {
        await chrome.tabs.create({ url, active: true });
      } catch (error) {
        voiceStatus.textContent = "Could not open the microphone permission window: " + (error && error.message ? error.message : String(error));
      }
    }
  }

  function startVoiceListening() {
    if (!recognition || listening) return;
    manualStop = false;
    try {
      recognition.start();
      setListening(true);
      voiceStatus.textContent = "Listening. Say a task, or say “stop” at any time.";
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      if (/already started/i.test(message)) {
        setListening(true);
        voiceStatus.textContent = "Listening. Say a task, or say “stop” at any time.";
        return;
      }
      manualStop = true;
      setListening(false);
      voiceStatus.textContent = "Voice input could not start: " + message;
    }
  }

  function setupVoice() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      voiceToggle.disabled = true;
      voiceStatus.textContent = "Voice input is not available in this Chrome. Typing works.";
      return;
    }
    recognition = new SR();
    recognition.lang = "en-US";
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.onresult = (event) => {
      let interim = "";
      let finals = "";
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        const transcript = result[0] ? result[0].transcript : "";
        if (result.isFinal) finals += transcript + " ";
        else interim += transcript + " ";
      }
      const live = clean(interim || finals);
      if (live && isStopPhrase(live)) {
        voiceStatus.textContent = "Heard: " + live + " — stopping.";
        manualStop = true;
        setListening(false);
        try {
          recognition.stop();
        } catch (_) {
          // ignore
        }
        stopAutomation("voice", "stop command");
        return;
      }
      if (interim.trim()) voiceStatus.textContent = "Hearing: " + clean(interim);
      if (finals.trim()) {
        const text = clean(finals);
        voiceStatus.textContent = "Heard: " + text;
        handleVoiceCommand(text);
      }
    };
    recognition.onerror = async (event) => {
      const code = event && event.error;
      if (code === "no-speech" || code === "aborted") return;
      if (code === "not-allowed" || code === "service-not-allowed") {
        manualStop = true;
        setListening(false);
        const perm = await queryMicPermission();
        if (perm === "prompt") {
          voiceStatus.textContent = "Chrome needs microphone permission. Allow it in the small window, then speak.";
          openMicPermissionWindow();
        } else if (perm === "denied") {
          voiceStatus.textContent =
            "Microphone is blocked for this extension. Open chrome://settings/content/microphone, allow api-anything, then click Speak again.";
          voiceSay("The microphone is blocked. Allow it in Chrome settings, or type your task instead.");
        } else {
          voiceStatus.textContent = "Microphone permission was denied. Allow the microphone for this extension, or type your task.";
          voiceSay("Microphone permission was denied. You can type the task instead.");
        }
      } else if (code === "audio-capture") {
        manualStop = true;
        setListening(false);
        voiceStatus.textContent = "No microphone was found. Connect a microphone, then click Speak again, or type your task.";
      } else if (code === "network") {
        voiceStatus.textContent = "Voice recognition needs a network connection. Typing still works.";
      } else {
        voiceStatus.textContent = "Voice input error: " + code + ". You can type instead.";
      }
    };
    recognition.onend = () => {
      if (listening && !manualStop) {
        restartTimer = setTimeout(() => {
          restartTimer = null;
          if (!listening || manualStop) return;
          try {
            recognition.start();
          } catch (_) {
            setListening(false);
          }
        }, 350);
      } else {
        setListening(false);
      }
    };
    voiceToggle.addEventListener("click", async () => {
      if (listening) {
        manualStop = true;
        setListening(false);
        try {
          recognition.stop();
        } catch (_) {
          // ignore
        }
        voiceStatus.textContent = "Voice input paused.";
        return;
      }
      // The side panel cannot show Chrome's microphone permission prompt. A small extension window does it once.
      const perm = await queryMicPermission();
      if (perm === "granted") {
        startVoiceListening();
        return;
      }
      if (perm === "denied") {
        voiceStatus.textContent =
          "Microphone is blocked for this extension. Open chrome://settings/content/microphone, allow api-anything, then click Speak again.";
        voiceSay("The microphone is blocked. Allow it in Chrome settings, or type your task instead.");
        return;
      }
      voiceStatus.textContent = "Allow the microphone in the small window to start voice input.";
      openMicPermissionWindow();
    });
  }

  /* ------------------------------------------------------------------ tab I/O */

  function tabSend(tabId, msg) {
    return new Promise((resolve, reject) => {
      try {
        chrome.tabs.sendMessage(tabId, msg, (res) => {
          const err = chrome.runtime.lastError;
          if (err) reject(new Error(err.message));
          else resolve(res);
        });
      } catch (error) {
        reject(error);
      }
    });
  }

  function runtimeSend(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          const err = chrome.runtime.lastError;
          if (err) resolve({ ok: false, error: err.message });
          else resolve(res);
        });
      } catch (error) {
        resolve({ ok: false, error: String((error && error.message) || error) });
      }
    });
  }

  async function activeTab() {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs && tabs[0] ? tabs[0] : null;
  }

  async function ensureContent(tabId) {
    try {
      const pong = await tabSend(tabId, { type: "AA_PING" });
      if (pong && pong.ok) return;
    } catch (_) {
      // inject below
    }
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
    await sleep(180);
    const pong = await tabSend(tabId, { type: "AA_PING" });
    if (!pong || !pong.ok) throw new Error("Could not attach to this page.");
  }

  async function observeTab(tab) {
    await ensureContent(tab.id);
    const res = await tabSend(tab.id, { type: "AA_SNAPSHOT" });
    if (!res || res.ok !== true || !res.page) throw new Error((res && res.error) || "Could not read this page.");
    return res.page;
  }

  function pageShape(raw) {
    try {
      const u = new URL(raw);
      return u.host.replace(/^www\./i, "").toLowerCase() + (u.pathname.replace(/\/+$/, "") || "/");
    } catch (_) {
      return "";
    }
  }

  async function settle(tabId, expectUrl, fromUrl) {
    await sleep(500);
    const want = expectUrl ? pageShape(expectUrl) : "";
    const start = fromUrl ? pageShape(fromUrl) : "";
    const end = Date.now() + 12_000;
    while (Date.now() < end) {
      let tab;
      try {
        tab = await chrome.tabs.get(tabId);
      } catch (_) {
        break;
      }
      // After a navigation, the old page can still report "complete" for a moment.
      const shape = pageShape(tab.url);
      const arrived = !want || shape === want;
      // A redirect (canonical URL, sign-in, bot check) ends on another address: accept a changed one too.
      const moved = Boolean(start) && Boolean(shape) && shape !== start;
      if (tab.status === "complete" && (arrived || moved)) {
        await sleep(260);
        break;
      }
      await sleep(150);
    }
  }

  async function hud(tabId, title, sub, state) {
    if (typeof tabId !== "number") return;
    try {
      await tabSend(tabId, { type: "AA_HUD", title, sub, state });
    } catch (_) {
      // the page may have navigated; next snapshot injects the script again
    }
  }

  async function hudCurrent(state, title, sub, tabId) {
    if (typeof tabId === "number") {
      await hud(tabId, title, sub, state);
      return;
    }
    const tab = await activeTab();
    if (tab && typeof tab.id === "number") await hud(tab.id, title, sub, state);
  }

  function describeAction(action) {
    if (!action) return "Action";
    if (action.kind === "click") return 'Click "' + clean(action.expectedName) + '"';
    if (action.kind === "fill") return 'Type "' + clean(action.text) + '"' + (action.submit ? " and press Enter" : "");
    if (action.kind === "select") return 'Choose "' + clean(action.value) + '"';
    if (action.kind === "navigate") return "Open " + clean(action.url);
    if (action.kind === "back") return "Go back";
    if (action.kind === "press") return "Press " + clean(action.keyName);
    if (action.kind === "scroll") return "Scroll " + clean(action.direction);
    if (action.kind === "wait") return "Wait " + (Number(action.ms) || 0) + " ms";
    return action.kind;
  }

  /* -------------------------------------------------------------- OCR verify */

  async function verifyClick(tab, page, action) {
    let rect = action.rect;
    if (!rect && Array.isArray(page.elements)) {
      const el = page.elements.find((item) => item.id === action.elementId);
      if (el) rect = el.rect;
    }
    if (!rect) {
      return { verdict: "unavailable", accessibleName: action.expectedName || "", pageOcr: "", cropOcr: "", score: 0, summary: "No element rectangle for OCR; accessibility check only." };
    }
    // Scroll the target into view first so the screenshot and OCR crop contain the real button.
    if (action.elementId && typeof tab.id === "number") {
      try {
        const reveal = await tabSend(tab.id, {
          type: "AA_REVEAL",
          elementId: action.elementId,
          expectedName: action.expectedName || "",
        });
        if (reveal && reveal.ok && reveal.rect) {
          rect = reveal.rect;
          await sleep(180);
        }
      } catch (_) {
        // keep the snapshot rectangle; execute will still re-check the control
      }
    }
    const shot = await runtimeSend({ type: "AA_CAPTURE_TAB", windowId: tab.windowId });
    if (!shot || !shot.ok || !shot.dataUrl) {
      return {
        verdict: "unavailable",
        accessibleName: action.expectedName || "",
        pageOcr: "",
        cropOcr: "",
        score: 0,
        summary: "Screenshot was not available; click uses the accessibility check only.",
      };
    }
    try {
      const res = await api("/api/agent/verify", {
        screenshot: shot.dataUrl,
        viewport: page.viewport,
        candidate: { elementId: action.elementId, name: action.expectedName || "", rect },
      });
      return res.verification;
    } catch (error) {
      return {
        verdict: "unavailable",
        accessibleName: action.expectedName || "",
        pageOcr: "",
        cropOcr: "",
        score: 0,
        summary: "OCR server check failed (" + (error && error.message ? error.message : String(error)) + "); click uses the accessibility check only.",
      };
    }
  }

  /* ----------------------------------------------------------------- loop */

  function finish(kind, text, tabId) {
    running = false;
    stopCheckPolling();
    waiting = null;
    hideQuestion();
    setStatus(kind, text);
    if (kind === "done") {
      resultSummary.textContent = text;
      resultCard.hidden = false;
    }
    log(kind, text);
    voiceSay(text);
    hudCurrent(kind === "done" ? "done" : kind === "error" ? "error" : "stopped", kind === "done" ? "Done" : "Stopped", text, tabId).catch(() => {});
  }

  function stopAutomation(source, reason) {
    const active = running || Boolean(waiting);
    running = false;
    runSeq += 1;
    stopCheckPolling();
    const w = waiting;
    waiting = null;
    hideQuestion();
    if (w) w.resolve();
    stopSpeech();
    if (!active) {
      voiceStatus.textContent = "Nothing is running.";
      return;
    }
    const text = source === "voice" ? "Stopped by voice." : source === "page" ? "Stopped from the page." : "Stopped with the emergency stop button.";
    setStatus("stopped", text);
    log("stopped", text);
    voiceSay("Stopped.");
    hudCurrent("stopped", "Stopped.", text).catch(() => {});
    api("/api/agent/stop", { reason: reason || "stop" }).catch(() => {});
  }

  async function startTask(text, fromVoice) {
    const value = clean(text);
    if (!value) return;
    if (running) {
      voiceSay("A task is already running. Say stop to stop it first.");
      return;
    }
    if (isStopPhrase(value)) {
      stopAutomation(fromVoice ? "voice" : "button", "stop command");
      return;
    }
    taskText = value;
    taskInput.value = value;
    history = [];
    executedKeys = new Set();
    lastNote = "";
    resultCard.hidden = true;
    questionCard.hidden = true;
    eventsEl.textContent = "";
    taskTextEl.hidden = false;
    taskTextEl.textContent = "Task: " + value;
    running = true;
    const myRun = ++runSeq;
    setStatus("running", "Connecting…");
    log("user", value);
    voiceStatus.textContent = "";
    voiceSay(fromVoice ? "Starting." : "Starting: " + value.slice(0, 140));
    try {
      if (!token) {
        const health = await connect();
        applyHealth(health);
      }
    } catch (_) {
      finish("error", "Cannot reach the local server. Start the api-anything Browser Pilot server, then click Retry pairing in settings.");
      return;
    }
    if (!running || myRun !== runSeq) return;
    runAgent(myRun).catch((error) => {
      if (myRun !== runSeq || !running) return;
      const message = String((error && error.message) || error).split("\n")[0];
      log("error", "Error: " + message);
      finish("error", "Error: " + message);
    });
  }

  async function runAgent(myRun) {
    let pinnedTabId = null;
    let pinnedWindowId = null;
    while (running && myRun === runSeq) {
      if (history.filter((h) => h.type === "action").length >= MAX_STEPS) {
        finish("error", "I stopped after " + MAX_STEPS + " steps to avoid a loop.");
        return;
      }
      let tab;
      if (pinnedTabId === null) {
        tab = await activeTab();
        if (!tab || typeof tab.id !== "number") {
          finish("error", "Open a normal website tab, then start the task again.");
          return;
        }
        pinnedTabId = tab.id;
        pinnedWindowId = typeof tab.windowId === "number" ? tab.windowId : null;
      } else {
        try {
          tab = await chrome.tabs.get(pinnedTabId);
        } catch (_) {
          finish("error", "The tab I was working in was closed. Start the task again in another tab.");
          return;
        }
        if (pinnedWindowId !== null) {
          const activeInWindow = await chrome.tabs.query({ active: true, windowId: pinnedWindowId });
          if (!activeInWindow.length || activeInWindow[0].id !== pinnedTabId) {
            finish(
              "error",
              "I stopped because you switched to another tab. Switch back to the task tab and start again.",
              pinnedTabId,
            );
            return;
          }
        }
      }
      if (!/^https?:\/\//i.test(tab.url || "")) {
        finish("error", "Switch to a normal website tab (not chrome://), then start the task again.");
        return;
      }
      let page;
      try {
        page = await observeTab(tab);
      } catch (error) {
        finish("error", "I could not read this tab: " + (error && error.message ? error.message : String(error)));
        return;
      }
      if (!running || myRun !== runSeq) return;

      setStatus("running", "Thinking…");
      await hud(tab.id, "Working…", "Reading " + (page.title || hostOf(page.url)), "running");
      let data;
      try {
        data = await api("/api/agent/plan", { task: taskText, page, history });
      } catch (error) {
        const message = String((error && error.message) || error).split("\n")[0];
        if (/Cannot reach|Failed to fetch|NetworkError/i.test(message)) {
          finish("error", "Cannot reach the local server. Is the Browser Pilot server still running?");
          return;
        }
        throw error;
      }
      if (!running || myRun !== runSeq) return;
      const decision = data.decision;
      if (decision.note && decision.note !== lastNote) {
        lastNote = decision.note;
        log("status", decision.note);
      }

      if (decision.type === "done") {
        finish("done", decision.summary);
        return;
      }
      if (decision.type === "error") {
        finish("error", decision.message);
        return;
      }
      if (decision.type === "question") {
        log("question", decision.question.prompt);
        await hud(tab.id, "Waiting for you", decision.say || decision.question.prompt.slice(0, 140), "wait");
        voiceSay(decision.say || decision.question.prompt);
        await askQuestion(decision.question, page.url, tab.id);
        if (!running || myRun !== runSeq) return;
        continue;
      }
      if (decision.type !== "action") throw new Error("The server returned an unknown plan.");

      const action = decision.action;
      const key =
        action.key ||
        (action.kind === "navigate"
          ? "nav:" + action.url
          : action.kind === "click"
            ? "click:" + page.url + ":" + norm(action.expectedName)
            : action.kind + ":" + page.url);
      if (executedKeys.has(key)) {
        log("action", "Skipped a repeated action: " + describeAction(action));
        history.push({ type: "action", action: action.kind, key, ok: false, url: page.url, urlAfter: page.url, detail: "Skipped repeated action", expectedName: action.expectedName });
        continue;
      }

      let verification = null;
      if (action.kind === "click") {
        setStatus("running", "Checking the button with OCR…");
        await hud(tab.id, "Checking button…", "Accessibility + page OCR + crop OCR", "running");
        verification = await verifyClick(tab, page, action);
        if (verification && verification.verdict === "mismatch") {
          executedKeys.add(key);
          log("verify bad", "OCR check: " + verification.summary);
          history.push({
            type: "verification",
            ok: false,
            key,
            elementId: action.elementId,
            expectedName: action.expectedName,
            url: page.url,
            verdict: verification.verdict,
            detail: verification.summary,
          });
          await hud(tab.id, "Click blocked", verification.summary, "error");
          voiceSay("The OCR check and the accessibility label do not agree. I will not click that button.");
          await sleep(550);
          continue;
        }
        if (verification) log("verify", "OCR check: " + verification.summary);
      }

      const actionLine = describeAction(action) + (verification && verification.verdict === "match" ? "  ✓ OCR + accessibility" : "");
      log("action", actionLine);
      await hud(tab.id, decision.say || describeAction(action), verification ? verification.summary : "On " + (page.title || hostOf(page.url)), "running");
      if (action.say && (action.kind === "click" || action.kind === "select" || action.kind === "navigate")) {
        // Short spoken updates help when the user is watching the side panel; avoid repeating long text.
        if (action.kind === "click" || action.kind === "select") voiceSay(action.say);
      }

      let result = { ok: true };
      try {
        if (action.kind === "navigate") {
          if (!/^https?:\/\//i.test(String(action.url || ""))) throw new Error("I can only open http(s) pages.");
          await chrome.tabs.update(tab.id, { url: action.url });
        } else if (action.kind === "back") {
          await chrome.tabs.goBack(tab.id);
        } else {
          result = await tabSend(tab.id, { type: "AA_EXECUTE", action });
        }
      } catch (error) {
        result = { ok: false, error: String((error && error.message) || error) };
      }
      if (!running || myRun !== runSeq) return;
      executedKeys.add(key);
      if (!result || result.ok === false) {
        const message = (result && result.error) || "The step failed.";
        log("error", "Step failed: " + message);
        history.push({
          type: "action",
          action: action.kind,
          key,
          ok: false,
          url: page.url,
          urlAfter: page.url,
          ...(action.elementId ? { elementId: action.elementId } : {}),
          ...(action.expectedName ? { expectedName: action.expectedName } : {}),
          detail: message,
        });
        voiceSay("That step did not work. I will try another way.");
        setStatus("running", "Trying another way…");
        await sleep(550);
        continue;
      }

      if (action.kind !== "wait" && action.kind !== "scroll")
        await settle(tab.id, action.kind === "navigate" ? action.url : undefined, page.url);
      let afterTab = null;
      try {
        afterTab = await chrome.tabs.get(pinnedTabId);
      } catch (_) {
        // the tab may have closed; the next loop iteration reports it
      }
      const urlAfter = (afterTab && afterTab.url) || page.url;
      history.push({
        type: "action",
        action: action.kind,
        key,
        ok: true,
        url: page.url,
        urlAfter,
        ...(action.elementId ? { elementId: action.elementId } : {}),
        ...(action.expectedName ? { expectedName: action.expectedName } : {}),
        detail: describeAction(action),
        ...(action.kind === "fill" || action.kind === "select" ? { text: action.kind === "fill" ? action.text : action.value } : {}),
        ...(verification ? { verdict: verification.verdict } : {}),
      });
      await sleep(220);
    }
  }

  /* ------------------------------------------------------------------ events */

  function bindEvents() {
    settingsToggle.addEventListener("click", () => {
      settingsPanel.hidden = !settingsPanel.hidden;
    });
    saveServerButton.addEventListener("click", async () => {
      let value = clean(serverInput.value).replace(/\/+$/, "");
      if (!/^https?:\/\//i.test(value)) value = "http://" + value;
      try {
        new URL(value);
      } catch (_) {
        settingsNote.textContent = "That server address is not valid.";
        return;
      }
      server = value;
      token = "";
      await chrome.storage.local.set({ aaServer: server });
      await chrome.storage.local.remove("aaToken");
      try {
        const health = await connect();
        applyHealth(health);
      } catch (error) {
        settingsNote.textContent = "Cannot reach " + server + ": " + (error && error.message ? error.message : String(error));
      }
    });
    reconnectButton.addEventListener("click", async () => {
      token = "";
      await chrome.storage.local.remove("aaToken");
      try {
        const health = await connect();
        applyHealth(health);
      } catch (error) {
        settingsNote.textContent = "Cannot reach " + server + ". Start the launcher, then retry. " + (error && error.message ? error.message : String(error));
      }
    });
    muteToggle.addEventListener("change", async () => {
      muted = Boolean(muteToggle.checked);
      if (muted) stopSpeech();
      await chrome.storage.local.set({ aaMuted: muted });
    });
    startButton.addEventListener("click", () => startTask(taskInput.value, false));
    taskInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        startTask(taskInput.value, false);
      }
    });
    for (const chip of document.querySelectorAll(".chip[data-example]")) {
      chip.addEventListener("click", () => {
        taskInput.value = chip.getAttribute("data-example") || "";
        taskInput.focus();
      });
    }
    stopButton.addEventListener("click", () => stopAutomation("button", "stop button"));
    stopTop.addEventListener("click", () => stopAutomation("button", "stop button"));
    try {
      const port = chrome.runtime.connect({ name: "sidepanel" });
      port.onMessage.addListener((msg) => {
        if (msg && msg.type === "AA_STOP_FROM_PAGE") {
          voiceStatus.textContent = "Stopped from the page.";
          stopAutomation("page", "page stop button");
        }
      });
    } catch (_) {
      // the runtime port is optional
    }
    chrome.runtime.onMessage.addListener((msg) => {
      if (!msg || typeof msg.type !== "string") return undefined;
      if (msg.type === "AA_MIC_GRANTED") {
        startVoiceListening();
      } else if (msg.type === "AA_MIC_ERROR" && !listening) {
        voiceStatus.textContent = "Microphone was not allowed. Click Speak, then Allow in the Chrome prompt, or type your task.";
      }
      return undefined;
    });
  }

  async function init() {
    try {
      const saved = await chrome.storage.local.get({ aaServer: DEFAULT_SERVER, aaToken: "", aaMuted: false });
      server = clean(saved.aaServer || DEFAULT_SERVER).replace(/\/+$/, "") || DEFAULT_SERVER;
      token = saved.aaToken || "";
      muted = Boolean(saved.aaMuted);
      serverInput.value = server;
      muteToggle.checked = muted;
    } catch (_) {
      server = DEFAULT_SERVER;
    }
    bindEvents();
    setupVoice();
    try {
      const health = await connect();
      applyHealth(health);
    } catch (error) {
      setConn("Start server", "bad");
      ocrPill.textContent = "OCR —";
      ocrPill.className = "mini-pill warn";
      const message = error && error.message ? error.message : String(error);
      settingsNote.textContent = "Cannot reach " + server + ". Start the api-anything Browser Pilot server, then retry. " + message;
      ocrStatusLine.textContent = "Not connected.";
    }
    setInterval(() => {
      if (!running && connKind !== "ok") connect().then(applyHealth).catch(() => {});
    }, 5000);
  }

  init();
})();
