// High-accuracy browser-local MediaPipe Face Landmarker module
// - Fuses blendshape probabilities with geometric EAR (Eye Aspect Ratio)
// - Adapts resting neutral baselines per person
// - Smooths signals via trimmed moving average + EMA dead-zone
// - Supports 2-point corner calibration (Top-Left / Bottom-Right)
// Video frames NEVER leave the browser.

const WASM_URL = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.22-rc.20250304/wasm";
const MODEL_URL = "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";

const clamp01 = (v) => Math.max(0, Math.min(1, v));
const dist2D = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

function scoreOf(cats, name) {
  const m = cats.find((c) => c.categoryName === name);
  return m ? m.score : 0;
}

function computeEAR(lm) {
  const lW = dist2D(lm[33], lm[133]) || 0.001;
  const lV = (dist2D(lm[159], lm[145]) + dist2D(lm[158], lm[153])) / 2;
  const rW = dist2D(lm[362], lm[263]) || 0.001;
  const rV = (dist2D(lm[386], lm[374]) + dist2D(lm[385], lm[380])) / 2;
  return (lV / lW + rV / rW) / 2;
}

function computeIrisOffset(lm) {
  if (lm.length < 474) return { dx: 0, dy: 0 };
  const lW = lm[133].x - lm[33].x || 0.001;
  const rW = lm[263].x - lm[362].x || 0.001;
  const lH = lm[145].y - lm[159].y || 0.001;
  const rH = lm[374].y - lm[386].y || 0.001;
  const lx = (lm[468].x - lm[33].x) / lW - 0.5;
  const rx = (lm[473].x - lm[362].x) / rW - 0.5;
  const ly = (lm[468].y - lm[159].y) / lH - 0.5;
  const ry = (lm[473].y - lm[386].y) / rH - 0.5;
  return { dx: -((lx + rx) / 2), dy: (ly + ry) / 2 };
}

class MovingAverage {
  constructor(size = 5) {
    this.size = size;
    this.buf = [];
  }
  push(v) {
    this.buf.push(v);
    if (this.buf.length > this.size) this.buf.shift();
    if (this.buf.length >= 4) {
      const sorted = [...this.buf].sort((a, b) => a - b);
      const inner = sorted.slice(1, -1);
      return inner.reduce((s, x) => s + x, 0) / inner.length;
    }
    return this.buf.reduce((s, x) => s + x, 0) / this.buf.length;
  }
  reset() {
    this.buf = [];
  }
}

export async function startLocalTracker({ videoEl, onSignals, onStatus }) {
  let stopped = false;
  let rafId = 0;
  let stream = null;
  let landmarker = null;

  let neutralHeadX = 0.5, neutralHeadY = 0.5, neutralIrisX = 0, neutralIrisY = 0;
  let lastHeadX = 0.5, lastHeadY = 0.5, lastIrisX = 0, lastIrisY = 0;
  let lastRawDX = 0, lastRawDY = 0;
  let hasCenter = false;

  let calMinX = null, calMaxX = null, calMinY = null, calMaxY = null;
  let emaGX = 0.5, emaGY = 0.5;

  let openEarBase = 0.28, earCalibFrames = 0;
  let browBase = 0.06, mouthBase = 0.04, smileBase = 0.06;

  const blinkSmooth = new MovingAverage(5);
  const browSmooth = new MovingAverage(5);
  const mouthSmooth = new MovingAverage(5);
  const smileSmooth = new MovingAverage(5);
  const gxSmooth = new MovingAverage(5);
  const gySmooth = new MovingAverage(5);

  const recenter = () => {
    neutralHeadX = lastHeadX;
    neutralHeadY = lastHeadY;
    neutralIrisX = lastIrisX;
    neutralIrisY = lastIrisY;
    hasCenter = true;
    emaGX = 0.5;
    emaGY = 0.5;
    gxSmooth.reset();
    gySmooth.reset();
  };

  const captureCorner = (corner) => {
    if (!hasCenter) return false;
    if (corner === "topLeft") {
      calMinX = lastRawDX;
      calMinY = lastRawDY;
    } else {
      calMaxX = lastRawDX;
      calMaxY = lastRawDY;
    }
    return true;
  };

  const clearCalibration = () => {
    calMinX = null;
    calMaxX = null;
    calMinY = null;
    calMaxY = null;
    recenter();
  };

  const resetBaselines = () => {
    openEarBase = 0.28;
    earCalibFrames = 0;
    browBase = 0.06;
    mouthBase = 0.04;
    smileBase = 0.06;
    blinkSmooth.reset();
    browSmooth.reset();
    mouthSmooth.reset();
    smileSmooth.reset();
    clearCalibration();
  };

  const stop = () => {
    stopped = true;
    if (rafId) cancelAnimationFrame(rafId);
    if (stream) stream.getTracks().forEach((t) => t.stop());
    if (videoEl) videoEl.srcObject = null;
    if (landmarker) landmarker.close();
    onStatus("idle", "Camera stopped.");
  };

  try {
    onStatus("loading", "Requesting local camera access...");
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" }, audio: false });
    videoEl.srcObject = stream;
    await videoEl.play();

    const vision = await import("https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.22-rc.20250304/vision_bundle.mjs");
    const fileset = await vision.FilesetResolver.forVisionTasks(WASM_URL);
    const origErr = console.error;
    console.error = (...args) => {
      if (typeof args[0] === "string" && args[0].includes("INFO: Created TensorFlow Lite XNNPACK delegate")) {
        console.info(...args);
        return;
      }
      origErr(...args);
    };
    const create = (delegate) =>
      vision.FaceLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: MODEL_URL, delegate },
        outputFaceBlendshapes: true,
        runningMode: "VIDEO",
        numFaces: 1,
      });
    try {
      try { landmarker = await create("GPU"); } catch { landmarker = await create("CPU"); }
    } finally {
      console.error = origErr;
    }
    onStatus("active", "Tracking locally in browser.");

    let lastTime = -1;
    const tick = () => {
      if (stopped || !landmarker) return;
      if (videoEl.readyState >= 2 && videoEl.currentTime !== lastTime) {
        lastTime = videoEl.currentTime;
        let res;
        try { res = landmarker.detectForVideo(videoEl, performance.now()); } catch { rafId = requestAnimationFrame(tick); return; }
        const cats = res.faceBlendshapes?.[0]?.categories;
        const lm = res.faceLandmarks?.[0];
        if (cats && lm?.length >= 390) {
          const quality = dist2D(lm[33], lm[263]) >= 0.085 ? "good" : "low";
          const rawBlink = (scoreOf(cats, "eyeBlinkLeft") + scoreOf(cats, "eyeBlinkRight")) / 2;
          const ear = computeEAR(lm);
          if (rawBlink < 0.25) {
            if (earCalibFrames < 20) {
              openEarBase = (openEarBase * earCalibFrames + ear) / (earCalibFrames + 1);
              earCalibFrames += 1;
            } else {
              openEarBase = openEarBase * 0.985 + ear * 0.015;
            }
          }
          const earClosure = clamp01((openEarBase - ear) / Math.max(0.08, openEarBase * 0.62));
          const fusedBlink = clamp01(rawBlink * 0.55 + earClosure * 0.45);

          const rawBrow = Math.max(scoreOf(cats, "browInnerUp"), (scoreOf(cats, "browOuterUpLeft") + scoreOf(cats, "browOuterUpRight")) / 2);
          const rawMouth = scoreOf(cats, "jawOpen");
          const rawSmile = (scoreOf(cats, "mouthSmileLeft") + scoreOf(cats, "mouthSmileRight")) / 2;
          if (rawBrow < browBase + 0.16) browBase = browBase * 0.98 + rawBrow * 0.02;
          if (rawMouth < mouthBase + 0.16) mouthBase = mouthBase * 0.98 + rawMouth * 0.02;
          if (rawSmile < smileBase + 0.16) smileBase = smileBase * 0.98 + rawSmile * 0.02;

          const nose = lm[1] || { x: 0.5, y: 0.5 };
          const headX = 1 - nose.x, headY = nose.y;
          const iris = computeIrisOffset(lm);
          lastHeadX = headX; lastHeadY = headY; lastIrisX = iris.dx; lastIrisY = iris.dy;
          if (!hasCenter) { recenter(); }

          const lookL = (scoreOf(cats, "eyeLookOutLeft") + scoreOf(cats, "eyeLookInRight")) / 2;
          const lookR = (scoreOf(cats, "eyeLookInLeft") + scoreOf(cats, "eyeLookOutRight")) / 2;
          const lookU = (scoreOf(cats, "eyeLookUpLeft") + scoreOf(cats, "eyeLookUpRight")) / 2;
          const lookD = (scoreOf(cats, "eyeLookDownLeft") + scoreOf(cats, "eyeLookDownRight")) / 2;

          const rawDX = (headX - neutralHeadX) + (iris.dx - neutralIrisX) * 0.55 + (lookR - lookL) * 0.2;
          const rawDY = (headY - neutralHeadY) + (iris.dy - neutralIrisY) * 0.65 + (lookD - lookU) * 0.22;
          lastRawDX = rawDX;
          lastRawDY = rawDY;

          const mappedX = (calMinX !== null && calMaxX !== null && Math.abs(calMaxX - calMinX) > 0.03)
            ? clamp01(0.08 + ((rawDX - calMinX) / (calMaxX - calMinX)) * 0.84)
            : clamp01(0.5 + rawDX * 4.4);
          const mappedY = (calMinY !== null && calMaxY !== null && Math.abs(calMaxY - calMinY) > 0.025)
            ? clamp01(0.12 + ((rawDY - calMinY) / (calMaxY - calMinY)) * 0.76)
            : clamp01(0.5 + rawDY * 4.8);

          const avgGX = gxSmooth.push(mappedX);
          const avgGY = gySmooth.push(mappedY);
          if (Math.abs(avgGX - emaGX) > 0.008) emaGX = emaGX * 0.72 + avgGX * 0.28;
          if (Math.abs(avgGY - emaGY) > 0.008) emaGY = emaGY * 0.72 + avgGY * 0.28;

          onSignals({
            blink: blinkSmooth.push(fusedBlink),
            brow: browSmooth.push(clamp01((rawBrow - browBase) / Math.max(0.2, 1 - browBase))),
            mouth: mouthSmooth.push(clamp01((rawMouth - mouthBase) / Math.max(0.2, 1 - mouthBase))),
            smile: smileSmooth.push(clamp01((rawSmile - smileBase) / Math.max(0.2, 1 - smileBase))),
            ear,
            gazeX: emaGX,
            gazeY: emaGY,
            quality,
            faceDetected: true,
          });
        } else {
          onSignals({ blink: 0, brow: 0, mouth: 0, smile: 0, ear: 0, gazeX: emaGX, gazeY: emaGY, quality: "none", faceDetected: false });
        }
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  } catch (err) {
    stop();
    onStatus("error", err?.message || "Camera unavailable. Use Hover Dwell, Voice, or Keys 1–8.");
  }
  return { stop, recenter, resetBaselines, captureCorner, clearCalibration };
}