let dataset = null;
let requests = [];
let settings = { language: "en", soundEnabled: true, vibrationEnabled: true };
let ws = null;
let roomCode = "";
let deferredInstallPrompt = null;
let pushConfig = { enabled: false, publicKey: null };
let pushSubscriptionReady = false;
let serviceWorkerRegistrationPromise = null;
let audioContext = null;
let alertMedia = null;
window.__caretakerAlertBeepCount = 0;

const elPairCard = document.getElementById("pairCard");
const elPairForm = document.getElementById("pairForm");
const elPairInput = document.getElementById("pairInput");
const elPairErr = document.getElementById("pairErr");
const elDashboard = document.getElementById("dashboardArea");
const elPairedText = document.getElementById("pairedCodeText");
const elSwitchBtn = document.getElementById("switchRoomBtn");
const elFeed = document.getElementById("feed");
const elConn = document.getElementById("connInfo");
const elChips = document.getElementById("quickChips");
const elSound = document.getElementById("soundBtn");
const elNotify = document.getElementById("notificationStatus");
const elNotificationBell = document.getElementById("notificationBell");
const elNotificationUnread = document.getElementById("notificationUnread");
const elInstall = document.getElementById("installBtn");
const elStats = document.getElementById("statsLine");
const elPushStatus = document.getElementById("pushStatus");
let unreadNotificationCount = 0;

function updateUnreadNotificationIndicator() {
  if (!elNotificationUnread) return;
  elNotificationUnread.hidden = unreadNotificationCount === 0;
  elNotificationUnread.textContent = unreadNotificationCount > 99 ? "99+" : String(unreadNotificationCount);
  elNotificationBell?.setAttribute(
    "aria-label",
    unreadNotificationCount ? `Patient notifications, ${unreadNotificationCount} unread` : "Patient notifications",
  );
}

function markNotificationUnread() {
  unreadNotificationCount += 1;
  updateUnreadNotificationIndicator();
}

elNotificationBell?.addEventListener("click", async () => {
  unreadNotificationCount = 0;
  updateUnreadNotificationIndicator();
  if (settings.soundEnabled) await unlockAudio();
  document.getElementById("feed")?.scrollIntoView({ behavior: "smooth", block: "start" });
});

function formatRoom(code) {
  const c = String(code || "").replace(/\D/g, "").slice(0, 6);
  return c.length === 6 ? `${c.slice(0, 3)} ${c.slice(3)}` : c || "------";
}

function updateNotifyBtn() {
  if (!elNotify) return;
  if (!("Notification" in window)) {
    elNotify.textContent = "Notifications: Unsupported";
    elNotify.title = "This browser does not support notifications.";
    elNotify.className = "btn";
    return;
  }
  if (Notification.permission === "granted") {
    if (pushConfig.enabled && window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window) {
      elNotify.textContent = pushSubscriptionReady ? "Notifications: Push On" : "Notifications: Setting Up";
      elNotify.title = pushSubscriptionReady
        ? "Background notifications are enabled for this phone."
        : "Push notifications are being initialized.";
    } else {
      elNotify.textContent = "Notifications: Enabled";
      elNotify.title = "Alerts appear while this page is open. Background push requires HTTPS and server VAPID keys.";
    }
    elNotify.className = "btn btn-active-green";
  } else if (Notification.permission === "denied") {
    elNotify.textContent = "Notifications: Blocked";
    elNotify.className = "btn btn-danger";
    elNotify.title = "Notifications are blocked. Allow notifications for this site in browser settings.";
  } else {
    elNotify.textContent = "Notifications: Permission Needed";
    elNotify.className = "btn";
    elNotify.title = "The browser notification prompt will appear after you interact with this page.";
  }
}

function setPushStatus(message) {
  elPushStatus.textContent = message;
}

function backgroundPushSupported() {
  return window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window;
}

function base64UrlToBytes(value) {
  const padding = "=".repeat((4 - (value.length % 4)) % 4);
  const encoded = (value + padding).replace(/-/g, "+").replace(/_/g, "/");
  const binary = window.atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function syncPushSubscription(createIfMissing = false) {
  if (!pushConfig.enabled || !roomCode) return false;
  if (!backgroundPushSupported()) {
    pushSubscriptionReady = false;
    setPushStatus("Background push requires HTTPS and a browser with Web Push support. Live alerts still work while this page is open.");
    updateNotifyBtn();
    return false;
  }
  try {
    const registration = await serviceWorkerRegistrationPromise;
    if (!registration) throw new Error("Service Worker registration is unavailable.");
    let subscription = await registration.pushManager.getSubscription();
    if (!subscription && createIfMissing) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: base64UrlToBytes(pushConfig.publicKey),
      });
    }
    if (!subscription) {
      pushSubscriptionReady = false;
      updateNotifyBtn();
      return false;
    }

    const response = await fetch("/api/push/subscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ room: roomCode, subscription: subscription.toJSON() }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.detail || "Could not register this phone for push alerts.");
    pushSubscriptionReady = true;
    setPushStatus("Background push alerts are enabled for this paired room.");
    updateNotifyBtn();
    return true;
  } catch (error) {
    pushSubscriptionReady = false;
    setPushStatus(`Background alert setup failed: ${error.message}`);
    console.error("Background push subscription failed.", error);
    updateNotifyBtn();
    return false;
  }
}

async function disablePushSubscription() {
  try {
    const registration = await serviceWorkerRegistrationPromise;
    if (!registration) throw new Error("Service Worker registration is unavailable.");
    const subscription = await registration.pushManager.getSubscription();
    if (subscription) {
      const response = await fetch("/api/push/subscribe", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ room: roomCode, endpoint: subscription.endpoint }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.detail || "Could not disable push alerts on the server.");
      await subscription.unsubscribe();
    }
    pushSubscriptionReady = false;
    setPushStatus("Background push alerts are disabled for this phone.");
    updateNotifyBtn();
  } catch (error) {
    setPushStatus(`Could not disable background alerts: ${error.message}`);
    console.error("Could not disable background push alerts.", error);
  }
}

async function loadPushConfig() {
  try {
    const response = await fetch("/api/push/config");
    if (!response.ok) throw new Error(`Push settings returned HTTP ${response.status}.`);
    const config = await response.json();
    pushConfig = {
      enabled: config.enabled === true,
      publicKey: config.publicKey || null,
    };
    updateNotifyBtn();
    if (
      pushConfig.enabled
      && "Notification" in window
      && Notification.permission === "granted"
      && roomCode
    ) {
      await syncPushSubscription(true);
    }
  } catch (error) {
    pushConfig = { enabled: false, publicKey: null };
    setPushStatus(`Could not load background alert settings: ${error.message}`);
    console.error("Could not load background push configuration.", error);
    updateNotifyBtn();
  }
}

async function unlockAudio() {
  const AudioContextConstructor = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextConstructor) return false;
  if (!audioContext) audioContext = new AudioContextConstructor();
  if (audioContext.state === "suspended") await audioContext.resume();
  await primeAlertMedia();
  return audioContext.state === "running";
}

function createAlertToneUrl() {
  const sampleRate = 22050;
  const duration = 1.2;
  const sampleCount = Math.floor(sampleRate * duration);
  const buffer = new ArrayBuffer(44 + sampleCount * 2);
  const view = new DataView(buffer);
  const writeString = (offset, value) => {
    for (let i = 0; i < value.length; i += 1) view.setUint8(offset + i, value.charCodeAt(i));
  };
  writeString(0, "RIFF");
  view.setUint32(4, 36 + sampleCount * 2, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(36, "data");
  view.setUint32(40, sampleCount * 2, true);
  for (let i = 0; i < sampleCount; i += 1) {
    const time = i / sampleRate;
    const inBurst = (time < 0.18) || (time >= 0.28 && time < 0.46) || (time >= 0.56 && time < 0.74);
    const burstTime = inBurst ? time % 0.28 : 0;
    const envelope = inBurst ? Math.sin(Math.min(1, burstTime / 0.18) * Math.PI) : 0;
    const frequency = 880;
    const sample = Math.sin(2 * Math.PI * frequency * time) * 0.72 * envelope;
    view.setInt16(44 + i * 2, Math.max(-32767, Math.min(32767, sample * 32767)), true);
  }
  return URL.createObjectURL(new Blob([buffer], { type: "audio/wav" }));
}

function ensureAlertMedia() {
  if (alertMedia) return alertMedia;
  alertMedia = new Audio(createAlertToneUrl());
  alertMedia.preload = "auto";
  alertMedia.volume = 1;
  return alertMedia;
}

let alertMediaPrimed = false;
async function primeAlertMedia() {
  const media = ensureAlertMedia();
  if (alertMediaPrimed) return;
  media.muted = true;
  try {
    await media.play();
    media.pause();
    media.currentTime = 0;
    alertMediaPrimed = true;
  } catch (error) {
    media.load();
  } finally {
    media.muted = false;
  }
}

async function unlockAudioFromUserInteraction() {
  if (!settings.soundEnabled) return;
  const ready = await unlockAudio();
  if (ready) {
    elSound.title = "Alert sound is ready on this device.";
  }
}

document.addEventListener("pointerdown", unlockAudioFromUserInteraction, true);
document.addEventListener("keydown", unlockAudioFromUserInteraction, true);

async function showNotification(req) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  if (pushConfig.enabled && document.visibilityState !== "visible") return;
  const title = req.urgency === "urgent"
    ? `URGENT: ${req.needName[settings.language] || req.needName.en}`
    : `Patient Need: ${req.needName[settings.language] || req.needName.en}`;
  const opts = {
    body: req.message,
    tag: req.id,
    icon: "/static/icon-192.png",
    badge: "/static/icon-192.png",
    vibrate: req.urgency === "urgent" ? [250, 90, 250, 90, 280] : [160, 80, 160],
    requireInteraction: req.urgency === "urgent",
    data: { url: `/caretaker?room=${roomCode}` },
  };
  try {
    if (serviceWorkerRegistrationPromise) {
      const reg = await serviceWorkerRegistrationPromise;
      if (reg) {
        await reg.showNotification(title, opts);
        return;
      }
    }
    const n = new Notification(title, opts);
    n.onclick = () => { window.focus(); n.close(); };
  } catch (error) {
    setPushStatus(`Could not display the patient alert: ${error.message}`);
    console.error("Could not display the patient notification.", error);
  }
}

async function beep(urgency = "normal") {
  if (!settings.soundEnabled) return;
  const ready = await unlockAudio();
  if (ready) {
    window.__caretakerAlertBeepCount += 1;
    const media = ensureAlertMedia();
    media.muted = false;
    media.currentTime = 0;
    try {
      await media.play();
    } catch (error) {
      console.warn("HTML alert audio playback failed.", error);
    }
    const pattern = urgency === "urgent" ? [0, 0.24, 0.48] : [0, 0.2];
    const freq = urgency === "urgent" ? 880 : 660;
    pattern.forEach((delay) => {
      const osc = audioContext.createOscillator();
      const gain = audioContext.createGain();
      osc.type = urgency === "urgent" ? "sawtooth" : "sine";
      osc.frequency.value = freq;
      gain.gain.value = urgency === "urgent" ? 0.28 : 0.20;
      osc.connect(gain);
      gain.connect(audioContext.destination);
      osc.start(audioContext.currentTime + delay);
      osc.stop(audioContext.currentTime + delay + 0.18);
    });
  } else {
    setPushStatus("Alert sound is blocked by the browser. Tap the Sound button or interact with this page, then try again.");
    elSound.title = "Tap Sound: On once to unlock this browser's audio for alerts.";
  }
  if (settings.vibrationEnabled && navigator.vibrate) {
    navigator.vibrate(urgency === "urgent" ? [240, 90, 240, 90, 260] : [160, 80, 160]);
  }
}

function wsSend(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

function renderChips() {
  if (!dataset) return;
  elChips.innerHTML = "";
  const lang = settings.language || "en";
  dataset.quickAskPrompts.forEach((chip) => {
    const btn = document.createElement("button");
    btn.className = "btn";
    btn.textContent = chip[lang];
    btn.addEventListener("click", () => {
      wsSend({ type: "ask", question: chip[lang], language: lang });
    });
    elChips.appendChild(btn);
  });
}

function renderFeed() {
  const openCount = requests.filter((r) => r.stage === "created" || r.stage === "delivered").length;
  const ansCount = requests.filter((r) => r.stage === "answered" || r.stage === "closed").length;
  elStats.textContent = `${openCount} open · ${ansCount} answered · ${requests.length} total`;

  elFeed.innerHTML = "";
  if (!requests.length) {
    const empty = document.createElement("div");
    empty.className = "card muted";
    empty.textContent = `Paired with patient ${formatRoom(roomCode)}. Waiting for requests...`;
    elFeed.appendChild(empty);
    return;
  }

  requests.forEach((req) => {
    const card = document.createElement("div");
    const isUrgent = req.urgency === "urgent";
    const isAsk = req.isSomethingElse || req.type === "ask";
    const isDone = req.stage === "answered" || req.stage === "closed";
    card.className = `card${isUrgent ? " urgent" : isAsk ? " ask" : ""}${isDone ? " done" : ""}`;

    const meta = document.createElement("div");
    meta.className = "meta";
    const time = new Date(req.timestamp).toLocaleTimeString();
    meta.textContent = `${isUrgent ? "Urgent" : isAsk ? "Yes/No Ask" : req.urgency} · ${req.level.replace("_", " ")} · ${time} · ${req.source} · ${req.stage}`;
    card.appendChild(meta);

    const title = document.createElement("h3");
    title.style.margin = "0.45rem 0 0.25rem";
    title.style.fontSize = "1.25rem";
    title.textContent = req.needName[settings.language] || req.needName.en;
    card.appendChild(title);

    const msg = document.createElement("p");
    msg.style.margin = "0";
    msg.style.fontSize = "1.02rem";
    msg.textContent = req.message;
    card.appendChild(msg);

    if (req.askPrompt) {
      const askLine = document.createElement("p");
      askLine.className = "meta";
      askLine.style.color = "#d8b4fe";
      askLine.textContent = `Question: "${req.askPrompt.question}" — ${req.askPrompt.answer ? `Answered: ${req.askPrompt.answer.toUpperCase()}` : "Waiting for patient..."}`;
      card.appendChild(askLine);
    }

    if (req.replySent) {
      const sent = document.createElement("p");
      sent.className = "meta";
      sent.style.color = "#6ee7b7";
      sent.textContent = `Replied: ${req.replySent.text}`;
      card.appendChild(sent);
    }

    if (Array.isArray(req.replies)) {
      const row = document.createElement("div");
      row.className = "reply-row";
      req.replies.forEach((text) => {
        const b = document.createElement("button");
        b.className = "btn";
        b.textContent = text;
        b.addEventListener("click", () => wsSend({ type: "reply", requestId: req.id, replyText: text }));
        row.appendChild(b);
      });
      if (req.stage !== "closed") {
        const closeBtn = document.createElement("button");
        closeBtn.className = "btn btn-danger";
        closeBtn.textContent = "Close";
        closeBtn.addEventListener("click", () => wsSend({ type: "request:close", requestId: req.id }));
        row.appendChild(closeBtn);
      }
      card.appendChild(row);
    }

    elFeed.appendChild(card);
  });
}

function upsert(item) {
  const idx = requests.findIndex((r) => r.id === item.id);
  if (idx === -1) requests.unshift(item);
  else requests[idx] = item;
  requests = requests.slice(0, 50);
}

function showDashboard(code) {
  roomCode = code;
  pushSubscriptionReady = false;
  localStorage.setItem("sada_caretaker_room", code);
  elPairedText.textContent = formatRoom(code);
  elPairCard.style.display = "none";
  elDashboard.style.display = "block";
  connectWs();
  updateNotifyBtn();
  if (pushConfig.enabled && Notification.permission === "granted") syncPushSubscription(true);
}

function showPairScreen() {
  if (ws) {
    try { ws.onclose = null; ws.close(); } catch {}
    ws = null;
  }
  elPairInput.value = roomCode || "";
  elPairCard.style.display = "block";
  elDashboard.style.display = "none";
}

function connectWs() {
  if (!roomCode) return;
  if (ws) {
    try { ws.onclose = null; ws.close(); } catch {}
  }
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.onopen = () => {
    wsSend({ type: "join", role: "caretaker", room: roomCode });
    elConn.textContent = "Live WebSocket connected · real-time alerts enabled.";
  };
  ws.onmessage = async (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "sync") {
      requests = msg.requests || [];
      const caretakerSoundEnabled = settings.soundEnabled;
      const caretakerVibrationEnabled = settings.vibrationEnabled;
      settings = { ...(msg.settings || {}), soundEnabled: caretakerSoundEnabled, vibrationEnabled: caretakerVibrationEnabled };
      elSound.textContent = `Sound: ${settings.soundEnabled ? "On" : "Off"}`;
      elSound.className = `btn${settings.soundEnabled ? " btn-active-green" : ""}`;
      const pCount = msg.presence?.patientCount || 0;
      elConn.textContent = `Connected to Room ${formatRoom(roomCode)} · ${pCount} patient online.`;
      renderChips();
      renderFeed();
    } else if (msg.type === "settings:update") {
      settings = { ...(msg.settings || settings), soundEnabled: settings.soundEnabled, vibrationEnabled: settings.vibrationEnabled };
      elSound.textContent = `Sound: ${settings.soundEnabled ? "On" : "Off"}`;
      elSound.className = `btn${settings.soundEnabled ? " btn-active-green" : ""}`;
    } else if (msg.type === "presence") {
      const pCount = msg.presence?.patientCount || 0;
      elConn.textContent = `Connected to Room ${formatRoom(roomCode)} · ${pCount} patient online.`;
    } else if (msg.type === "request:new") {
      upsert(msg.request);
      markNotificationUnread();
      if (settings.soundEnabled) await unlockAudio();
      await beep(msg.request.urgency);
      showNotification(msg.request);
      renderFeed();
    } else if (msg.type === "request:update" || msg.type === "reply:new") {
      upsert(msg.request);
      renderFeed();
    } else if (msg.type === "answer:new" && msg.request) {
      upsert(msg.request);
      renderFeed();
    } else if (msg.type === "order:reset") {
      requests = [];
      renderFeed();
    }
  };
  ws.onclose = () => {
    elConn.textContent = "Reconnecting...";
    setTimeout(connectWs, 2000);
  };
}

elPairForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const clean = elPairInput.value.replace(/\D/g, "");
  if (clean.length !== 6) {
    elPairErr.style.display = "block";
    return;
  }
  elPairErr.style.display = "none";
  showDashboard(clean);
});

elSwitchBtn.addEventListener("click", () => {
  showPairScreen();
});

elSound.addEventListener("click", async () => {
  settings.soundEnabled = !settings.soundEnabled;
  elSound.textContent = `Sound: ${settings.soundEnabled ? "On" : "Off"}`;
  elSound.className = `btn${settings.soundEnabled ? " btn-active-green" : ""}`;
  wsSend({ type: "settings:update", settings: { soundEnabled: settings.soundEnabled } });
  if (settings.soundEnabled) {
    if (await unlockAudio()) {
      await beep("normal");
      setPushStatus("Alert sound is ready on this device.");
    } else {
      setPushStatus("This browser could not enable alert audio.");
    }
  } else {
    setPushStatus("Alert sound is off.");
  }
});
elSound.title = "Tap Sound: On once to test and unlock in-page audio alerts.";

document.getElementById("askForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = document.getElementById("askInput");
  const q = input.value.trim();
  if (!q) return;
  wsSend({ type: "ask", question: q, language: settings.language });
  input.value = "";
});

let notificationPermissionPromptStarted = false;

async function completeNotificationInitialization() {
  updateNotifyBtn();
  if (!("Notification" in window)) {
    setPushStatus("This browser does not support notifications. Live dashboard alerts will still appear while the page is open.");
    return;
  }
  if (Notification.permission === "denied") {
    setPushStatus("Notifications are blocked. Open this browser’s site settings for this page and allow Notifications.");
    return;
  }
  if (Notification.permission !== "granted") return;

  await serviceWorkerRegistrationPromise;
  if (pushConfig.enabled) {
    if (roomCode) await syncPushSubscription(true);
    else setPushStatus("Notifications are enabled. Pair with a patient to finish background push setup.");
  } else {
    setPushStatus("Notifications are enabled for this page. Background push is not configured on this server.");
  }
}

async function requestNotificationPermissionFromInteraction() {
  if (notificationPermissionPromptStarted || !("Notification" in window)) return;
  if (settings.soundEnabled) await unlockAudio();
  if (Notification.permission !== "default") {
    await completeNotificationInitialization();
    return;
  }
  notificationPermissionPromptStarted = true;
  removePermissionPromptInteractions();
  try {
    await Notification.requestPermission();
  } catch (error) {
    console.error("Notification permission request failed.", error);
  }
  await completeNotificationInitialization();
}

function removePermissionPromptInteractions() {
  document.removeEventListener("pointerdown", requestNotificationPermissionFromInteraction, true);
  document.removeEventListener("keydown", requestNotificationPermissionFromInteraction, true);
}

async function initializeNotificationFlow() {
  updateNotifyBtn();
  if (!("Notification" in window)) {
    await completeNotificationInitialization();
    return;
  }
  if (Notification.permission === "granted" || Notification.permission === "denied") {
    await completeNotificationInitialization();
    if (Notification.permission === "granted" && settings.soundEnabled) {
      const unlockAfterInteraction = async () => {
        await unlockAudio();
        document.removeEventListener("pointerdown", unlockAfterInteraction, true);
        document.removeEventListener("keydown", unlockAfterInteraction, true);
      };
      document.addEventListener("pointerdown", unlockAfterInteraction, true);
      document.addEventListener("keydown", unlockAfterInteraction, true);
    }
    return;
  }
  document.addEventListener("pointerdown", requestNotificationPermissionFromInteraction, true);
  document.addEventListener("keydown", requestNotificationPermissionFromInteraction, true);
}

if ("permissions" in navigator) {
  navigator.permissions.query({ name: "notifications" }).then((status) => {
    status.addEventListener("change", completeNotificationInitialization);
  }).catch(() => {});
}

window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  if (elInstall) elInstall.style.display = "inline-flex";
});

if (elInstall) {
  elInstall.addEventListener("click", async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    const { outcome } = await deferredInstallPrompt.userChoice;
    if (outcome === "accepted") {
      elInstall.style.display = "none";
      deferredInstallPrompt = null;
    }
  });
}

if ("serviceWorker" in navigator) {
  serviceWorkerRegistrationPromise = navigator.serviceWorker.register("/sw.js").catch((error) => {
    setPushStatus(`Could not register the notification service worker: ${error.message}`);
    console.error("Could not register the notification service worker.", error);
    return null;
  });
} else {
  serviceWorkerRegistrationPromise = Promise.resolve(null);
}

loadPushConfig().then(initializeNotificationFlow);

fetch("/api/needs").then((r) => r.json()).then((data) => {
  dataset = data;
  renderChips();
  const qsRoom = (new URLSearchParams(location.search).get("room") || "").replace(/\D/g, "");
  const saved = (localStorage.getItem("sada_caretaker_room") || "").replace(/\D/g, "");
  if (qsRoom.length === 6) {
    showDashboard(qsRoom);
  } else if (saved.length === 6) {
    showDashboard(saved);
  } else {
    showPairScreen();
  }
});