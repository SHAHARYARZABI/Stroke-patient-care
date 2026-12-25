import { startLocalTracker } from "/static/tracker.js";

const elLang = document.getElementById("language");
const elMethod = document.getElementById("selectionMethod");
const elSpeed = document.getElementById("scanSpeedSec");
const elGesture = document.getElementById("faceGesture");
const elTh = document.getElementById("faceThreshold");
const elThVal = document.getElementById("thVal");
const elMsg = document.getElementById("calibMsg");
const elVideo = document.getElementById("calibVideo");
const elCamBtn = document.getElementById("camCalibBtn");

let ws = null;
let tracker = null;
let liveSignal = 0.2;

function wsSend(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

const roomCode = (
  new URLSearchParams(location.search).get("room") ||
  localStorage.getItem("sada_patient_room") ||
  localStorage.getItem("sada_caretaker_room") ||
  "000000"
).replace(/\D/g, "").slice(0, 6) || "000000";

function connectWs() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.onopen = () => wsSend({ type: "join", role: "setup", room: roomCode });
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "sync" || msg.type === "settings:update") {
      const s = msg.settings;
      elLang.value = s.language;
      elMethod.value = s.selectionMethod;
      elSpeed.value = String(s.scanSpeedSec);
      elGesture.value = s.faceGesture;
      elTh.value = String(s.faceThreshold);
      elThVal.textContent = Number(s.faceThreshold).toFixed(2);
    }
  };
}

elTh.addEventListener("input", () => {
  elThVal.textContent = Number(elTh.value).toFixed(2);
});

document.getElementById("saveBtn").addEventListener("click", () => {
  wsSend({
    type: "settings:update",
    settings: {
      language: elLang.value,
      selectionMethod: elMethod.value,
      scanSpeedSec: Number(elSpeed.value),
      faceGesture: elGesture.value,
      faceThreshold: Number(elTh.value),
    },
  });
  elMsg.textContent = "Settings saved and synced to patient & caretaker screens.";
});

document.getElementById("resetBtn").addEventListener("click", async () => {
  await fetch(`/api/order/reset?room=${roomCode}`, { method: "POST" });
  elMsg.textContent = "Learned order and history reset to safe defaults.";
});

elCamBtn.addEventListener("click", async () => {
  if (tracker) {
    tracker.stop();
    tracker = null;
    elVideo.style.display = "none";
    elCamBtn.textContent = "Enable Webcam";
    return;
  }
  elVideo.style.display = "block";
  elCamBtn.textContent = "Stop Webcam";
  tracker = await startLocalTracker({
    videoEl: elVideo,
    onStatus: (_s, detail) => { elMsg.textContent = detail; },
    onSignals: (sig) => { liveSignal = sig[elGesture.value] || 0; },
  });
});

document.getElementById("autoCalibBtn").addEventListener("click", () => {
  const neutral = [];
  const gesture = [];
  elMsg.textContent = "Step 1/2: Keep a neutral face for 2.5 seconds...";
  const t1 = setInterval(() => neutral.push(liveSignal), 100);
  setTimeout(() => {
    clearInterval(t1);
    const nAvg = neutral.reduce((a, b) => a + b, 0) / Math.max(1, neutral.length);
    elMsg.textContent = `Step 2/2: Hold "${elGesture.value}" gesture for 2.5 seconds...`;
    const t2 = setInterval(() => gesture.push(liveSignal), 100);
    setTimeout(() => {
      clearInterval(t2);
      const peak = gesture.reduce((m, v) => Math.max(m, v), nAvg + 0.2);
      const computed = Math.max(0.18, Math.min(0.92, Number((nAvg + (peak - nAvg) * 0.55).toFixed(2))));
      elTh.value = String(computed);
      elThVal.textContent = computed.toFixed(2);
      wsSend({ type: "settings:update", settings: { faceThreshold: computed } });
      elMsg.textContent = `Auto-set saved threshold ${computed.toFixed(2)}.`;
    }, 2500);
  }, 2500);
});

connectWs();