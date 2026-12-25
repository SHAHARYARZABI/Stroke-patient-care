import { iconSvg } from "/static/icons.js";
import { startLocalTracker } from "/static/tracker.js";

const METHOD_LIST = [
  { id: "pointer_dwell", en: "Hover Dwell", ur: "Hover Dwell" },
  { id: "voice", en: "Voice", ur: "Awaz" },
  { id: "key_button", en: "Key / Button", ur: "Button / Key" },
  { id: "blink_scan", en: "Blink Scan", ur: "Blink Scan" },
  { id: "eye_gaze", en: "Eye Gaze", ur: "Nazar (Gaze)" },
  { id: "face_switch", en: "Face Switch", ur: "Chehra Switch" },
];
const previewMode = new URLSearchParams(location.search).get("preview") === "1";

const SPOKEN_NUMS = {
  "1": 0, one: 0, won: 0, first: 0, aik: 0, ek: 0,
  "2": 1, two: 1, to: 1, too: 1, second: 1, do: 1,
  "3": 2, three: 2, third: 2, teen: 2,
  "4": 3, four: 3, for: 3, fourth: 3, char: 3, chaar: 3,
  "5": 4, five: 4, fifth: 4, paanch: 4, panch: 4,
  "6": 5, six: 5, sixth: 5, che: 5, cheh: 5,
  "7": 6, seven: 6, seventh: 6, saat: 6,
  "8": 7, eight: 7, eighth: 7, aath: 7,
};

let dataset = null;
let settings = {
  language: "en",
  selectionMethod: "pointer_dwell",
  scanSpeedSec: 3,
  faceGesture: "smile",
  faceThreshold: 0.45,
  blinkLongMs: 750,
  gazeDwellMs: 1100,
};
let orderedNeedIds = {};
let activeAsk = null;
let selectedLevelId = null;
let scanIndex = 0;
let scanTimer = null;
let currentTiles = [];
let cooldown = false;
let holding = false;
let pendingTimer = null;
let tracker = null;
let ws = null;
let lastGazeZone = null;
let dwellIdx = null;
let dwellStart = 0;
let gazePauseUntil = 0;
let selectPauseUntil = 0;
let lastScreenKey = "";
let gazeCalibStep = "idle";
let hoverInterval = null;
let voiceRec = null;
let voicePaused = false;
let voiceHeard = "";
let blinkStart = null, blinkDip = null, blinkOpenSince = null, blinkArmed = false;
let faceHoldStart = null, faceOpenSince = null, armed = false;

const elContainer = document.getElementById("tileContainer");
const elTitle = document.getElementById("screenTitle");
const elStatus = document.getElementById("statusBar");
const elMethodTabs = document.getElementById("methodTabs");
const elVoiceBanner = document.getElementById("voiceBanner");
const elReply = document.getElementById("replyBanner");
const elCancel = document.getElementById("cancelBanner");
const elCooldown = document.getElementById("cooldownBanner");
const elLangBtn = document.getElementById("langToggle");
const elCamBtn = document.getElementById("camBtn");
const elCamVideo = document.getElementById("camVideo");
const elCamInfo = document.getElementById("camInfo");
const elCamControls = document.getElementById("camControls");
const elGazeDot = document.getElementById("gazeDot");
const elGazeCore = document.getElementById("gazeDotCore");
const elRoomText = document.getElementById("roomCodeText");
const elCopyRoom = document.getElementById("copyRoomBtn");
const elNewRoom = document.getElementById("newRoomBtn");

let roomCode = "000000";
let caretakerCount = 0;

if (previewMode) {
  elCopyRoom.hidden = true;
  elNewRoom.hidden = true;
}

function formatRoom(code) {
  const c = String(code || "").replace(/\D/g, "").slice(0, 6);
  return c.length === 6 ? `${c.slice(0, 3)} ${c.slice(3)}` : c || "------";
}

function updateRoomUi() {
  if (elRoomText) elRoomText.textContent = formatRoom(roomCode);
}

async function initRoomCode() {
  if (previewMode) {
    roomCode = "";
    updateRoomUi();
    return;
  }
  const qsRoom = new URLSearchParams(location.search).get("room");
  const cleanQs = qsRoom ? qsRoom.replace(/\D/g, "") : "";
  if (cleanQs.length === 6) {
    roomCode = cleanQs;
    localStorage.setItem("sada_patient_room", roomCode);
    updateRoomUi();
    return;
  }
  const saved = (localStorage.getItem("sada_patient_room") || "").replace(/\D/g, "");
  if (saved.length === 6) {
    roomCode = saved;
    updateRoomUi();
    return;
  }
  try {
    const res = await fetch("/api/room/new", { method: "POST" });
    const data = await res.json();
    if (data?.room) roomCode = data.room;
  } catch {
    roomCode = String(Math.floor(100000 + Math.random() * 900000));
  }
  localStorage.setItem("sada_patient_room", roomCode);
  updateRoomUi();
}

function wsSend(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

function updateMethodTabs() {
  const lang = settings.language || "en";
  elMethodTabs.innerHTML = "";
  METHOD_LIST.forEach((m) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `method-tab${settings.selectionMethod === m.id ? " active" : ""}`;
    b.textContent = m[lang];
    b.addEventListener("click", () => {
      voicePaused = false;
      gazeCalibStep = "idle";
      wsSend({ type: "settings:update", settings: { selectionMethod: m.id } });
    });
    elMethodTabs.appendChild(b);
  });

  if (settings.selectionMethod === "voice") {
    elCamBtn.className = `btn${!voicePaused ? " btn-active-green" : ""}`;
    elCamBtn.textContent = !voicePaused
      ? lang === "ur" ? "Mic Chalu" : "Mic Active"
      : lang === "ur" ? "Mic Band" : "Mic Paused";
  } else {
    elCamBtn.className = `btn${tracker ? " btn-active-green" : ""}`;
    elCamBtn.textContent = tracker
      ? lang === "ur" ? "Camera Band" : "Stop Camera"
      : lang === "ur" ? "Camera Shuru" : "Start Camera";
  }
}

function showCooldown(text) {
  cooldown = true;
  elCooldown.innerHTML = `<div style="display:flex;align-items:center;gap:0.65rem;">${iconSvg("check", 22)}<strong style="font-size:1.15rem;">${text}</strong></div><span class="meta">Short cooldown pause...</span>`;
  elCooldown.style.display = "flex";
  setTimeout(() => {
    cooldown = false;
    elCooldown.style.display = "none";
  }, 2400);
}

function cancelPending() {
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
    elCancel.style.display = "none";
  }
}

function triggerSelect(idx = scanIndex, fromCamera = false) {
  if (cooldown || pendingTimer || !currentTiles.length) return;
  const target = currentTiles[Math.min(idx, currentTiles.length - 1)];
  if (!target) return;
  if (fromCamera) {
    blinkArmed = false;
    armed = false;
    blinkStart = null;
    blinkDip = null;
    blinkOpenSince = null;
    faceHoldStart = null;
    faceOpenSince = null;
    holding = false;
    selectPauseUntil = performance.now() + 1800;
    setTileProgress(-1, 0);
  }
  const isFinal = target.kind !== "level" && target.kind !== "back";
  if (fromCamera && isFinal) {
    elCancel.innerHTML = "";
    const left = document.createElement("div");
    left.innerHTML = `<div class="meta" style="color:#fde68a;">Confirming camera selection (1.2s)</div><strong style="font-size:1.35rem;">${target.label}</strong>`;
    const btn = document.createElement("button");
    btn.className = "btn";
    btn.style.background = "#fbbf24";
    btn.style.color = "#0b1117";
    btn.style.borderColor = "#fbbf24";
    btn.textContent = "Cancel (Esc)";
    btn.addEventListener("click", cancelPending);
    const track = document.createElement("div");
    track.className = "progress-track";
    const fill = document.createElement("div");
    fill.className = "scan-fill";
    fill.style.background = "#fde68a";
    fill.style.animationDuration = "1.2s";
    track.appendChild(fill);
    elCancel.appendChild(left);
    elCancel.appendChild(btn);
    elCancel.appendChild(track);
    elCancel.style.display = "flex";
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      elCancel.style.display = "none";
      target.action();
    }, 1200);
    return;
  }
  target.action();
}

function setTileProgress(idx, ratio, color = "#38bdf8") {
  document.querySelectorAll(".tile .dwell-fill").forEach((el, i) => {
    el.style.width = i === idx ? `${Math.round(ratio * 100)}%` : "0%";
    if (i === idx) el.style.background = color;
  });
}

function highlightScan() {
  document.querySelectorAll(".tile").forEach((node, i) => {
    node.classList.toggle("active-scan", i === scanIndex);
  });
}

function restartScanTimer() {
  if (scanTimer) clearInterval(scanTimer);
  if (settings.selectionMethod === "blink_scan" || settings.selectionMethod === "face_switch") {
    scanTimer = setInterval(() => {
      if (cooldown || pendingTimer || holding || performance.now() < selectPauseUntil || !currentTiles.length) return;
      scanIndex = (scanIndex + 1) % currentTiles.length;
      highlightScan();
      animateScanBar();
    }, (settings.scanSpeedSec || 3) * 1000);
    animateScanBar();
  }
}

function animateScanBar() {
  document.querySelectorAll(".tile .scan-slot").forEach((slot, i) => {
    slot.innerHTML = "";
    if (i === scanIndex && (settings.selectionMethod === "blink_scan" || settings.selectionMethod === "face_switch") && !cooldown) {
      const fill = document.createElement("div");
      fill.className = "scan-fill";
      fill.style.background = slot.dataset.color || "#38bdf8";
      fill.style.animationDuration = `${settings.scanSpeedSec || 3}s`;
      slot.appendChild(fill);
    }
  });
}

function stopHoverDwell() {
  if (hoverInterval) {
    clearInterval(hoverInterval);
    hoverInterval = null;
  }
  setTileProgress(-1, 0);
}

function makeTile({ title, sub, icon, accent, bg, border, className, onClick, indexNum }) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = className || "tile";
  if (bg) btn.style.background = bg;
  if (border) btn.style.borderColor = border;

  if (className && (className.includes("tile-yes") || className.includes("tile-no"))) {
    btn.innerHTML = `<span style="position:absolute;top:14px;left:18px;" class="tile-num">${indexNum + 1}</span>${iconSvg(icon, 58, 2.4)}<h2>${title}</h2>`;
  } else {
    const head = document.createElement("div");
    head.className = "tile-head";
    const badge = document.createElement("div");
    badge.className = "icon-badge";
    badge.style.color = accent || "#7dd3fc";
    badge.innerHTML = iconSvg(icon, 25);
    const num = document.createElement("span");
    num.className = "tile-num";
    num.style.color = accent || "#94a3b8";
    num.textContent = sub && sub.includes("Urgent") ? `${indexNum + 1} · Urgent` : `${indexNum + 1}`;
    head.appendChild(badge);
    head.appendChild(num);

    const body = document.createElement("div");
    body.style.marginTop = "1rem";
    if (sub && !sub.includes("Urgent")) {
      const p = document.createElement("div");
      p.className = "tile-sub";
      p.style.color = accent || "#94a3b8";
      p.textContent = sub;
      body.appendChild(p);
    }
    const h = document.createElement(className?.includes("level") ? "h2" : "h3");
    h.textContent = title;
    body.appendChild(h);

    btn.appendChild(head);
    btn.appendChild(body);
  }

  const track = document.createElement("div");
  track.className = "progress-track";
  const scanSlot = document.createElement("div");
  scanSlot.className = "scan-slot";
  scanSlot.dataset.color = accent || "#38bdf8";
  scanSlot.style.height = "100%";
  const dwellFill = document.createElement("div");
  dwellFill.className = "progress-fill dwell-fill";
  dwellFill.style.position = "absolute";
  dwellFill.style.inset = "0 auto 0 0";
  track.appendChild(scanSlot);
  track.appendChild(dwellFill);
  btn.appendChild(track);

  btn.addEventListener("click", onClick);
  btn.addEventListener("mouseenter", () => {
    if (settings.selectionMethod !== "pointer_dwell" || cooldown) return;
    stopHoverDwell();
    scanIndex = indexNum;
    highlightScan();
    const start = performance.now();
    const ms = Math.min(1300, Math.max(650, settings.gazeDwellMs || 1000));
    hoverInterval = setInterval(() => {
      const ratio = Math.min(1, (performance.now() - start) / ms);
      setTileProgress(indexNum, ratio, accent || "#38bdf8");
      if (ratio >= 1) {
        stopHoverDwell();
        triggerSelect(indexNum, false);
      }
    }, 35);
  });
  btn.addEventListener("mouseleave", stopHoverDwell);
  return btn;
}

function renderCamControls() {
  if (!tracker) {
    elCamControls.style.display = "none";
    elGazeDot.style.display = "none";
    return;
  }
  elCamControls.style.display = "flex";
  elCamControls.innerHTML = "";

  if (settings.selectionMethod === "eye_gaze") {
    const centerBtn = document.createElement("button");
    centerBtn.className = "btn";
    centerBtn.textContent = "Center Gaze";
    centerBtn.addEventListener("click", () => {
      tracker?.recenter();
      gazeCalibStep = "idle";
      renderCamControls();
    });
    elCamControls.appendChild(centerBtn);

    if (gazeCalibStep === "idle") {
      const calBtn = document.createElement("button");
      calBtn.className = "btn";
      calBtn.style.borderColor = "rgba(251,191,36,0.6)";
      calBtn.style.color = "#fde68a";
      calBtn.textContent = "Calibrate Corners";
      calBtn.addEventListener("click", () => {
        tracker?.clearCalibration();
        gazeCalibStep = "topLeft";
        renderCamControls();
      });
      elCamControls.appendChild(calBtn);
    } else if (gazeCalibStep === "topLeft") {
      const b1 = document.createElement("button");
      b1.className = "btn";
      b1.style.background = "#fbbf24";
      b1.style.color = "#0b1117";
      b1.textContent = "1. Look Top-Left → Save";
      b1.addEventListener("click", () => {
        tracker?.captureCorner("topLeft");
        gazeCalibStep = "bottomRight";
        renderCamControls();
      });
      elCamControls.appendChild(b1);
    } else {
      const b2 = document.createElement("button");
      b2.className = "btn";
      b2.style.background = "#34d399";
      b2.style.color = "#0b1117";
      b2.textContent = "2. Look Bottom-Right → Done";
      b2.addEventListener("click", () => {
        tracker?.captureCorner("bottomRight");
        gazeCalibStep = "idle";
        renderCamControls();
      });
      elCamControls.appendChild(b2);
    }
  } else {
    elGazeDot.style.display = "none";
    const meter = document.createElement("div");
    meter.className = "meter";
    meter.innerHTML = `<div id="sigFill" class="meter-fill" style="width:0%"></div><div id="sigLine" class="meter-line" style="left:${Math.round((settings.faceThreshold || 0.45) * 100)}%"></div>`;
    const readout = document.createElement("span");
    readout.id = "sigText";
    readout.className = "meta";
    readout.textContent = `0.00 / ${(settings.faceThreshold || 0.45).toFixed(2)}`;
    const minus = document.createElement("button");
    minus.className = "mini-btn";
    minus.textContent = "−";
    minus.addEventListener("click", () => {
      const next = Number(Math.max(0.15, (settings.faceThreshold || 0.45) - 0.05).toFixed(2));
      wsSend({ type: "settings:update", settings: { faceThreshold: next } });
    });
    const plus = document.createElement("button");
    plus.className = "mini-btn";
    plus.textContent = "+";
    plus.addEventListener("click", () => {
      const next = Number(Math.min(0.95, (settings.faceThreshold || 0.45) + 0.05).toFixed(2));
      wsSend({ type: "settings:update", settings: { faceThreshold: next } });
    });
    const recal = document.createElement("button");
    recal.className = "btn";
    recal.textContent = "Recalibrate";
    recal.addEventListener("click", () => tracker?.resetBaselines());
    elCamControls.append(meter, readout, minus, plus, recal);
  }
}

function syncVoiceRecognition() {
  if (settings.selectionMethod !== "voice" || voicePaused) {
    if (voiceRec) {
      try { voiceRec.stop(); } catch (_) {}
      voiceRec = null;
    }
    if (settings.selectionMethod === "voice" && voicePaused) {
      elVoiceBanner.style.display = "flex";
      elVoiceBanner.innerHTML = `<span>Mic paused — click Mic Paused button to resume.</span>`;
    } else {
      elVoiceBanner.style.display = "none";
    }
    return;
  }
  const SpeechCtor = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechCtor) {
    elVoiceBanner.style.display = "flex";
    elVoiceBanner.textContent = "Voice API unavailable in this browser — use Hover Dwell or Keys 1–8.";
    return;
  }
  elVoiceBanner.style.display = "flex";
  elVoiceBanner.innerHTML = `<span>Listening — say tile number (1–8), "Yes/No", or "Back".</span>${voiceHeard ? `<span>Heard: "${voiceHeard}"</span>` : ""}`;
  if (voiceRec) return;

  const rec = new SpeechCtor();
  rec.continuous = true;
  rec.interimResults = false;
  rec.lang = settings.language === "ur" ? "ur-PK" : "en-US";
  rec.onresult = (ev) => {
    const last = ev.results[ev.results.length - 1];
    const phrase = (last && last[0] ? last[0].transcript : "").toLowerCase().trim();
    if (!phrase) return;
    voiceHeard = phrase;
    elVoiceBanner.innerHTML = `<span>Listening — say tile number (1–8), "Yes/No", or "Back".</span><span>Heard: "${voiceHeard}"</span>`;
    if (phrase.includes("cancel") || phrase.includes("stop") || phrase.includes("ruk")) { cancelPending(); return; }
    if (phrase.includes("back") || phrase.includes("wapis")) { if (selectedLevelId) { selectedLevelId = null; render(); } return; }
    if (activeAsk) {
      if (/\b(yes|haan|han|ji)\b/.test(phrase)) { triggerSelect(0, false); return; }
      if (/\b(no|nahi|na|nah)\b/.test(phrase)) { triggerSelect(1, false); return; }
    }
    for (const w of phrase.split(/\s+/)) {
      if (Object.prototype.hasOwnProperty.call(SPOKEN_NUMS, w)) {
        const idx = SPOKEN_NUMS[w];
        if (idx < currentTiles.length) { triggerSelect(idx, false); return; }
      }
    }
  };
  rec.onend = () => {
    if (voiceRec === rec && settings.selectionMethod === "voice" && !voicePaused) {
      try { rec.start(); } catch (_) {}
    }
  };
  try {
    rec.start();
    voiceRec = rec;
  } catch (_) {
    elVoiceBanner.textContent = "Could not start microphone — allow mic permission or use Hover Dwell.";
  }
}

function render() {
  if (!dataset) return;
  const lang = settings.language || "en";
  elLangBtn.textContent = lang === "en" ? "Roman Urdu" : "English";
  elStatus.textContent = `${METHOD_LIST.find((m) => m.id === settings.selectionMethod)?.[lang] || settings.selectionMethod} · ${caretakerCount} caretaker`;
  updateMethodTabs();
  renderCamControls();

  elContainer.innerHTML = "";
  currentTiles = [];
  scanIndex = 0;
  lastGazeZone = null;
  dwellIdx = null;
  const screenKey = activeAsk ? `yesno:${activeAsk.askId}` : selectedLevelId ? `needs:${selectedLevelId}` : "levels";
  if (screenKey !== lastScreenKey) {
    lastScreenKey = screenKey;
    const pauseUntil = performance.now() + 1800;
    gazePauseUntil = pauseUntil;
    selectPauseUntil = pauseUntil;
    blinkArmed = false;
    armed = false;
    blinkStart = null;
    blinkDip = null;
    blinkOpenSince = null;
    faceHoldStart = null;
    faceOpenSince = null;
    holding = false;
  }
  stopHoverDwell();

  if (activeAsk) {
    elTitle.textContent = lang === "ur" ? "Haan / Na Jawab" : "Yes / No Question";
    const hdr = document.createElement("div");
    hdr.className = "ask-header";
    hdr.innerHTML = `<p>${lang === "ur" ? "Caretaker Ka Sawal" : "Question from Caretaker"}</p><h2>${activeAsk.question}</h2>`;
    elContainer.appendChild(hdr);
    const grid = document.createElement("div");
    grid.className = "yesno-grid";
    const yesAction = () => {
      wsSend({ type: "answer", askId: activeAsk.askId, requestId: activeAsk.requestId, value: "yes", language: lang, selectionMethod: settings.selectionMethod });
      showCooldown(lang === "ur" ? "Jawab bhej diya: HAAN" : "Sent: YES");
      activeAsk = null;
      render();
    };
    const noAction = () => {
      wsSend({ type: "answer", askId: activeAsk.askId, requestId: activeAsk.requestId, value: "no", language: lang, selectionMethod: settings.selectionMethod });
      showCooldown(lang === "ur" ? "Jawab bhej diya: NA" : "Sent: NO");
      activeAsk = null;
      render();
    };
    currentTiles = [{ kind: "yesno", label: lang === "ur" ? "HAAN" : "YES", action: yesAction }, { kind: "yesno", label: lang === "ur" ? "NA" : "NO", action: noAction }];
    grid.appendChild(makeTile({ title: lang === "ur" ? "HAAN" : "YES", icon: "check", className: "tile tile-yes", onClick: yesAction, indexNum: 0 }));
    grid.appendChild(makeTile({ title: lang === "ur" ? "NA" : "NO", icon: "x", className: "tile tile-no", onClick: noAction, indexNum: 1 }));
    elContainer.appendChild(grid);
  } else if (selectedLevelId) {
    const level = dataset.levels.find((l) => l.id === selectedLevelId);
    elTitle.textContent = `${level.order}. ${level.name[lang]}`;
    const grid = document.createElement("div");
    grid.className = "tile-grid-needs";
    const order = orderedNeedIds[selectedLevelId] || [];
    const byId = Object.fromEntries(dataset.needs.map((n) => [n.id, n]));
    const needs = order.length === 6 ? order.map((id) => byId[id]) : dataset.needs.filter((n) => n.level === selectedLevelId);
    needs.forEach((need, idx) => {
      const isUrgent = need.urgency === "urgent";
      const action = () => {
        wsSend({ type: "request", needId: need.id, level: need.level, language: lang, selectionMethod: settings.selectionMethod });
        showCooldown(lang === "ur" ? `Bhej diya: ${need.name.ur}` : `Sent: ${need.name.en}`);
        selectedLevelId = null;
        render();
      };
      currentTiles.push({ kind: "need", label: need.name[lang], action });
      grid.appendChild(makeTile({
        title: need.name[lang],
        sub: isUrgent ? "Urgent" : "",
        icon: need.icon,
        accent: isUrgent ? "#fca5a5" : level.text,
        bg: isUrgent ? "rgba(185, 28, 28, 0.22)" : "#131d27",
        border: isUrgent ? "rgba(248, 113, 113, 0.7)" : level.border,
        className: "tile",
        onClick: action,
        indexNum: idx,
      }));
    });
    const elseAction = () => {
      wsSend({ type: "request", needId: null, level: selectedLevelId, isSomethingElse: true, language: lang, selectionMethod: settings.selectionMethod });
      showCooldown(lang === "ur" ? "Caretaker ko sawal ke liye bula diya" : "Asked caretaker for Yes/No question");
      selectedLevelId = null;
      render();
    };
    const backAction = () => { selectedLevelId = null; render(); };
    currentTiles.push({ kind: "else", label: lang === "ur" ? "Kuch Aur" : "Something Else", action: elseAction });
    currentTiles.push({ kind: "back", label: "Back", action: backAction });
    grid.appendChild(makeTile({ title: lang === "ur" ? "Kuch Aur" : "Something Else", sub: "Yes / No Help", icon: "help-circle", accent: "#d8b4fe", bg: "rgba(88, 28, 135, 0.3)", border: "rgba(192, 132, 252, 0.65)", onClick: elseAction, indexNum: 6 }));
    grid.appendChild(makeTile({ title: lang === "ur" ? "Wapis" : "Back", icon: "arrow-left", accent: "#cbd5e1", bg: "#0f172a", border: "#475569", onClick: backAction, indexNum: 7 }));
    elContainer.appendChild(grid);
  } else {
    elTitle.textContent = lang === "ur" ? "Zaroorat Ka Darja Chunein" : "Choose a Need Category";
    const grid = document.createElement("div");
    grid.className = "tile-grid-levels";
    dataset.levels.forEach((lvl, idx) => {
      const action = () => { selectedLevelId = lvl.id; render(); };
      currentTiles.push({ kind: "level", label: lvl.name[lang], action });
      grid.appendChild(makeTile({
        title: lvl.name[lang],
        sub: lvl.maslowName[lang],
        icon: lvl.icon,
        accent: lvl.text,
        bg: lvl.softBg,
        border: lvl.border,
        className: "tile level",
        onClick: action,
        indexNum: idx,
      }));
    });
    elContainer.appendChild(grid);
  }

  highlightScan();
  restartScanTimer();
  syncVoiceRecognition();
}

function connectWs() {
  if (previewMode) {
    elStatus.textContent = "Preview · not connected";
    return;
  }
  if (ws) {
    try { ws.onclose = null; ws.close(); } catch (_) {}
  }
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.onopen = () => wsSend({ type: "join", role: "patient", room: roomCode });
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "sync") {
      settings = msg.settings;
      orderedNeedIds = msg.orderedNeedIds;
      activeAsk = msg.activeAsk;
      caretakerCount = msg.presence?.caretakerCount || 0;
      render();
    } else if (msg.type === "presence") {
      caretakerCount = msg.presence?.caretakerCount || 0;
      const lang = settings.language || "en";
      elStatus.textContent = `${METHOD_LIST.find((m) => m.id === settings.selectionMethod)?.[lang] || settings.selectionMethod} · ${caretakerCount} caretaker`;
    } else if (msg.type === "ask:new") { activeAsk = msg.ask; render(); }
    else if (msg.type === "reply:new") {
      elReply.innerHTML = `<div style="display:flex;align-items:center;gap:0.75rem;">${iconSvg("volume-2", 26)}<div><div class="meta" style="color:#6ee7b7;">Caretaker Reply</div><strong style="font-size:1.45rem;">${msg.replyText}</strong></div></div>`;
      elReply.style.display = "flex";
    }
    else if (msg.type === "settings:update") { settings = msg.settings; render(); }
    else if (msg.type === "request:new") { orderedNeedIds = msg.orderedNeedIds; }
    else if (msg.type === "order:reset") { orderedNeedIds = msg.orderedNeedIds; activeAsk = null; render(); }
  };
  ws.onclose = () => { elStatus.textContent = "Reconnecting..."; setTimeout(connectWs, 2000); };
}

if (elCopyRoom) {
  elCopyRoom.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(roomCode);
      elCopyRoom.textContent = "Copied!";
      setTimeout(() => { elCopyRoom.textContent = "Copy"; }, 1500);
    } catch {
      elCopyRoom.textContent = roomCode;
    }
  });
}

if (elNewRoom) {
  elNewRoom.addEventListener("click", async () => {
    try {
      const res = await fetch("/api/room/new", { method: "POST" });
      const data = await res.json();
      if (data?.room) roomCode = data.room;
    } catch {
      roomCode = String(Math.floor(100000 + Math.random() * 900000));
    }
    localStorage.setItem("sada_patient_room", roomCode);
    updateRoomUi();
    connectWs();
  });
}

document.getElementById("nextBtn").addEventListener("click", () => {
  scanIndex = (scanIndex + 1) % Math.max(1, currentTiles.length);
  highlightScan();
  animateScanBar();
});
document.getElementById("selectBtn").addEventListener("click", () => triggerSelect());
elLangBtn.addEventListener("click", () => wsSend({ type: "settings:update", settings: { language: settings.language === "en" ? "ur" : "en" } }));

window.addEventListener("keydown", (e) => {
  if (e.key >= "1" && e.key <= "8") {
    const idx = Number(e.key) - 1;
    if (idx < currentTiles.length) {
      e.preventDefault();
      scanIndex = idx;
      highlightScan();
      triggerSelect(idx, false);
      return;
    }
  }
  if (e.code === "Space" || e.code === "Enter") { e.preventDefault(); triggerSelect(); }
  else if (e.code === "Escape") { cancelPending(); }
  else if (e.code === "ArrowRight" || e.code === "ArrowDown") {
    e.preventDefault();
    scanIndex = (scanIndex + 1) % Math.max(1, currentTiles.length);
    highlightScan();
    animateScanBar();
  } else if (e.code === "ArrowLeft" || e.code === "ArrowUp") {
    e.preventDefault();
    const len = Math.max(1, currentTiles.length);
    scanIndex = (scanIndex - 1 + len) % len;
    highlightScan();
    animateScanBar();
  }
});

elCamBtn.addEventListener("click", async () => {
  if (settings.selectionMethod === "voice") {
    voicePaused = !voicePaused;
    updateMethodTabs();
    syncVoiceRecognition();
    return;
  }
  if (tracker) {
    tracker.stop();
    tracker = null;
    holding = false;
    blinkArmed = false;
    armed = false;
    blinkStart = null;
    blinkDip = null;
    blinkOpenSince = null;
    faceHoldStart = null;
    faceOpenSince = null;
    elCamVideo.style.display = "none";
    elGazeDot.style.display = "none";
    setTileProgress(-1, 0);
    updateMethodTabs();
    renderCamControls();
    return;
  }
  elCamVideo.style.display = "block";
  tracker = await startLocalTracker({
    videoEl: elCamVideo,
    onStatus: (_s, detail) => { elCamInfo.textContent = detail; updateMethodTabs(); renderCamControls(); },
    onSignals: (sig) => {
      if (pendingTimer) return;
      const now = performance.now();
      const th = settings.faceThreshold || 0.45;
      const rel = th * 0.7;
      const intent = th * 0.58;

      const fillEl = document.getElementById("sigFill");
      const textEl = document.getElementById("sigText");
      const sigVal = settings.selectionMethod === "blink_scan" ? sig.blink : (sig[settings.faceGesture] || 0);
      if (fillEl) {
        fillEl.style.width = `${Math.min(100, Math.round(sigVal * 100))}%`;
        fillEl.style.background = sigVal >= th ? "#34d399" : "#38bdf8";
      }
      if (textEl) textEl.textContent = `${sigVal.toFixed(2)} / ${th.toFixed(2)}`;

      if (settings.selectionMethod === "blink_scan") {
        if (!sig.faceDetected || cooldown) {
          blinkStart = null; blinkDip = null; blinkOpenSince = null; blinkArmed = false; holding = false;
          setTileProgress(-1, 0);
          elCamInfo.textContent = cooldown ? "Request sent — short cooldown..." : "No face detected — sit in front light.";
          return;
        }
        if (!blinkArmed) {
          blinkStart = null; blinkDip = null; holding = false;
          setTileProgress(-1, 0);
          if (sig.blink < rel) {
            if (blinkOpenSince === null) blinkOpenSince = now;
            else if (now - blinkOpenSince >= 160 && now >= selectPauseUntil) {
              blinkArmed = true;
              blinkOpenSince = null;
            }
          } else {
            blinkOpenSince = null;
          }
          elCamInfo.textContent = now < selectPauseUntil
            ? "Reading pause — open eyes to get ready..."
            : "Open eyes once to arm next long blink.";
          return;
        }
        if (now < selectPauseUntil) {
          blinkStart = null; blinkDip = null; holding = false;
          setTileProgress(-1, 0);
          elCamInfo.textContent = "Reading pause...";
          return;
        }
        elCamInfo.textContent = sig.quality === "good" ? "Ready · hold long blink to select" : "Low framing — move slightly closer";
        const closed = blinkStart === null ? sig.blink >= th : sig.blink >= rel;
        holding = closed || sig.blink >= intent;
        if (closed) {
          blinkDip = null;
          if (blinkStart === null) {
            blinkStart = now;
            setTileProgress(scanIndex, 0.08, "#34d399");
          } else {
            const ratio = Math.min(1, (now - blinkStart) / (settings.blinkLongMs || 750));
            setTileProgress(scanIndex, ratio, "#34d399");
            if (ratio >= 1) {
              blinkStart = null; blinkArmed = false; blinkOpenSince = null; holding = false;
              setTileProgress(-1, 0);
              triggerSelect(undefined, true);
            }
          }
        } else if (blinkStart !== null) {
          if (blinkDip === null) blinkDip = now;
          else if (now - blinkDip > 140) { blinkStart = null; blinkDip = null; holding = false; setTileProgress(-1, 0); }
        }
      } else if (settings.selectionMethod === "face_switch") {
        if (!sig.faceDetected || cooldown) {
          faceHoldStart = null; faceOpenSince = null; armed = false; holding = false;
          setTileProgress(-1, 0);
          elCamInfo.textContent = cooldown ? "Request sent — short cooldown..." : "No face detected — sit in front light.";
          return;
        }
        if (!armed) {
          faceHoldStart = null; holding = false;
          setTileProgress(-1, 0);
          if (sigVal < rel) {
            if (faceOpenSince === null) faceOpenSince = now;
            else if (now - faceOpenSince >= 160 && now >= selectPauseUntil) {
              armed = true;
              faceOpenSince = null;
            }
          } else {
            faceOpenSince = null;
          }
          elCamInfo.textContent = now < selectPauseUntil ? "Reading pause..." : `Relax ${settings.faceGesture} to arm next selection.`;
          return;
        }
        if (now < selectPauseUntil) {
          faceHoldStart = null; holding = false;
          setTileProgress(-1, 0);
          return;
        }
        elCamInfo.textContent = sig.quality === "good" ? `Ready · hold ${settings.faceGesture} to select` : "Low framing — move slightly closer";
        holding = sigVal >= intent;
        if (sigVal >= th) {
          if (faceHoldStart === null) {
            faceHoldStart = now;
            setTileProgress(scanIndex, 0.1, "#34d399");
          } else {
            const ratio = Math.min(1, (now - faceHoldStart) / 260);
            setTileProgress(scanIndex, ratio, "#34d399");
            if (ratio >= 1) {
              armed = false; faceHoldStart = null; faceOpenSince = null; holding = false;
              setTileProgress(-1, 0);
              triggerSelect(undefined, true);
            }
          }
        } else {
          faceHoldStart = null;
          setTileProgress(-1, 0);
        }
      } else if (settings.selectionMethod === "eye_gaze" && sig.faceDetected) {
        const px = sig.gazeX * window.innerWidth;
        const py = sig.gazeY * window.innerHeight;
        elGazeDot.style.display = "flex";
        elGazeDot.style.left = `${px}px`;
        elGazeDot.style.top = `${py}px`;
        elCamInfo.textContent = gazeCalibStep === "idle"
          ? (sig.quality === "good" ? "Gaze tracking active — use Center Gaze or Calibrate Corners for best accuracy." : "Move slightly closer for accurate eye tracking.")
          : (gazeCalibStep === "topLeft" ? "Look at Tile 1 (Top-Left), then click Save." : "Look at Bottom-Right corner, then click Done.");

        if (gazeCalibStep !== "idle" || cooldown || now < gazePauseUntil) {
          dwellIdx = null;
          setTileProgress(-1, 0);
          return;
        }
        const nodes = Array.from(document.querySelectorAll(".tile"));
        let best = 0, bestD = Infinity, curD = Infinity;
        nodes.forEach((n, i) => {
          const r = n.getBoundingClientRect();
          const d = Math.hypot((px - (r.left + r.right) / 2) / Math.max(1, r.width), (py - (r.top + r.bottom) / 2) / Math.max(1, r.height));
          if (i === lastGazeZone) curD = d;
          if (d < bestD) { bestD = d; best = i; }
        });
        if (lastGazeZone !== null && lastGazeZone < nodes.length && best !== lastGazeZone && bestD > curD * 0.84) best = lastGazeZone;
        lastGazeZone = best;
        scanIndex = best;
        highlightScan();
        if (dwellIdx !== best) { dwellIdx = best; dwellStart = now; setTileProgress(best, 0); }
        else {
          const ratio = Math.min(1, (now - dwellStart) / (settings.gazeDwellMs || 1100));
          setTileProgress(best, ratio, "#7dd3fc");
          elGazeCore.style.transform = `scale(${1 + ratio * 1.35})`;
          if (ratio >= 1) { dwellIdx = null; setTileProgress(-1, 0); triggerSelect(best, true); }
        }
      }
    },
  });
  updateMethodTabs();
  renderCamControls();
});

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}

Promise.all([fetch("/api/needs").then((r) => r.json()), initRoomCode()]).then(([data]) => {
  dataset = data;
  if (previewMode) {
    render();
    elStatus.textContent = "Preview · not connected";
  } else {
    connectWs();
  }
});