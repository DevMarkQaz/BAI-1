/**
 * FAST-AI — Script.js v3.0
 * ─────────────────────────────────────────────────────
 * Cải tiến v3.0:
 *  1. Xóa quiz/survey — vào thẳng face scan
 *  2. Face ID ring — SVG tròn tiến trình 3 bước
 *  3. State machine FRONT→LEFT→RIGHT tự động
 *  4. Yaw detection từ tọa độ mũi/tai (fix lỗi hướng)
 *  5. Vercel-ready
 * ─────────────────────────────────────────────────────
 */

/* ═══════════════════════════════════════════════════
   STATE
   ═══════════════════════════════════════════════════ */
const state = {
  faceScore:     null,
  speechScore:   null,
  armScore:      null,
  mediaStream:   null,
  mediaRecorder: null,
  audioChunks:   [],
  armInterval:   null,
  analysisLog:   [],
  quizFastScore: 0,
  quizRiskScore: 0,
};

/* ═══════════════════════════════════════════════════
   SCREEN ROUTER
   ═══════════════════════════════════════════════════ */
function showScreen(id) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  const el = document.getElementById('screen-' + id);
  if (el) { el.offsetHeight; el.classList.add('active'); }
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

/* ═══════════════════════════════════════════════════
   HAPTIC FEEDBACK
   ═══════════════════════════════════════════════════ */
function haptic(type = 'light') {
  if (!navigator.vibrate) return;
  const patterns = { light:[20], medium:[40], heavy:[80,40,80], success:[30,20,60] };
  navigator.vibrate(patterns[type] || patterns.light);
}

/* ═══════════════════════════════════════════════════
   START — vào thẳng face scan (không có quiz)
   ═══════════════════════════════════════════════════ */
async function startCheck() {
  haptic('medium');
  showScreen('face');
  await initCamera();
}

/* ═══════════════════════════════════════════════════
   STEP 1: FACE — Face ID Ring + State Machine
   ═══════════════════════════════════════════════════ */

// Landmark indices (MediaPipe 478-point mesh)
const FACE_LM = {
  MOUTH_L: 61,
  MOUTH_R: 291,
  L_EYE_T: 159,
  L_EYE_B: 145,
  R_EYE_T: 386,
  R_EYE_B: 374,
  L_BROW:  70,
  R_BROW:  300,
  NOSE:    1,
  CHIN:    152,
  L_FACE:  234,   // left ear/cheek point
  R_FACE:  454,   // right ear/cheek point
};

// Ngưỡng phát hiện bất thường
const FACE_THR = {
  mouth: 0.028,
  eye:   0.18,
  brow:  0.022,
  smile: 0.13,
};

// Face ID ring: circumference = 2π × 148 ≈ 929.9
const RING_CIRCUM = 929.9;

// Scan steps state machine — direction-adaptive (works regardless of camera mirroring)
// Step 0: face front. Steps 1 & 2: any side, then opposite side.
const SCAN_STEPS = [
  { id: 'front', label: 'Nhìn thẳng vào camera',   holdMs: 3000, yawMin: -0.08, yawMax: 0.08 },
  { id: 'left',  label: '↔ Quay nhẹ sang một bên',  holdMs: 2000, adaptive: true },
  { id: 'right', label: '↔ Quay sang bên còn lại',  holdMs: 2000, adaptive: true },
];

// Detected yaw sign from step 1 (+1 or -1). 0 = not yet detected.
let _sideYawSign = 0;

let _faceLandmarker = null;
let _faceRafId      = null;
const _faceSamples  = [];

/* ── Tính yaw từ vị trí mũi-tai ──────────────── */
function computeHeadYaw(lm) {
  const nose = lm[FACE_LM.NOSE];
  const lEar = lm[FACE_LM.L_FACE];
  const rEar = lm[FACE_LM.R_FACE];
  if (!nose || !lEar || !rEar) return 0;
  const center = (lEar.x + rEar.x) / 2;
  const faceW  = Math.abs(rEar.x - lEar.x);
  if (faceW < 0.05) return 0;
  // Raw yaw: dương = mũi lệch phải trong frame; âm = lệch trái.
  // Chiều thực tế phụ thuộc vào việc browser có mirror ảnh front-cam hay không.
  // Vì vậy step 1 & 2 dùng |yaw| — không phụ thuộc vào dấu.
  return (nose.x - center) / faceW;
}

/* ── Cập nhật ring progress ───────────────────── */
function updateRing(stepIdx, stepProgress) {
  const ringEl = document.getElementById('face-ring-fill');
  if (!ringEl) return;
  const totalProgress = (stepIdx + stepProgress) / SCAN_STEPS.length;
  const offset = RING_CIRCUM * (1 - totalProgress);
  ringEl.style.strokeDashoffset = offset.toFixed(1);
  if (totalProgress >= 1) {
    ringEl.style.stroke = '#00ff88';
  } else if (totalProgress > 0) {
    ringEl.style.stroke = '#00d4ff';
  }
}

/* ── Cập nhật step dots ──────────────────────── */
function markStep(id, state) {
  const el = document.getElementById('fstep-' + id);
  if (!el) return;
  el.classList.toggle('active', state === 'active');
  el.classList.toggle('done',   state === 'done');
}

/* ── Khởi động camera ────────────────────────── */
async function initCamera() {
  const video  = document.getElementById('video');
  const status = document.getElementById('cam-status');
  const prompt = document.getElementById('scan-prompt');
  const btnCap = document.getElementById('btn-capture');

  status.textContent = '⏳ Đang mở camera...';
  status.style.color = '';
  if (prompt) prompt.textContent = '';

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false
    });
  } catch (camErr) {
    console.error('[Face] Camera error:', camErr);
    status.textContent = '❌ Không truy cập được camera — hãy bỏ qua bước này';
    status.style.color = '#fca5a5';
    return;
  }

  state.mediaStream = stream;
  video.srcObject   = stream;
  try { await video.play(); } catch(_) {}
  await new Promise(r => {
    if (video.readyState >= 2) return r();
    video.onloadedmetadata = r;
    setTimeout(r, 3000);
  });

  const ov = document.getElementById('canvas-overlay');
  ov.width  = video.videoWidth  || 640;
  ov.height = video.videoHeight || 480;

  status.textContent = '⏳ Đang tải AI model...';

  try {
    await _ensureFaceLandmarker();
    status.textContent = '✅ AI sẵn sàng — Nhìn thẳng rồi bấm Bắt đầu quét';
    status.style.color = '#6ee7b7';
    document.getElementById('face-legend').classList.remove('hidden');
    btnCap.disabled = false;
    btnCap.classList.add('ready');
    _startFacePreview(video, ov);
  } catch (aiErr) {
    console.error('[Face] AI model error:', aiErr);
    status.textContent = '⚠️ AI không tải được — có thể chụp thủ công hoặc bỏ qua';
    status.style.color = '#fbbf24';
    btnCap.disabled = false;
    btnCap.classList.add('ready');
  }
}

/* ── Dùng model đã preload ───────────────────── */
async function _ensureFaceLandmarker() {
  if (_faceLandmarker) return;
  if (window._preloadedFaceLM) { _faceLandmarker = window._preloadedFaceLM; return; }
  await _waitForModels(20000);
  if (window._preloadedFaceLM) { _faceLandmarker = window._preloadedFaceLM; return; }
  if (!window.FaceLandmarker || !window.FilesetResolver)
    throw new Error('MediaPipe classes chưa tải');
  await _loadFaceLandmarker();
}

async function _loadFaceLandmarker() {
  await _waitForMediaPipe(15000);
  const { FaceLandmarker, FilesetResolver } = window;
  const vision = window._mpVision || await FilesetResolver.forVisionTasks(
    'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm'
  );
  _faceLandmarker = await FaceLandmarker.createFromOptions(vision, {
    baseOptions: {
      modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
      delegate: 'GPU'
    },
    outputFaceBlendshapes: true,
    runningMode: 'VIDEO',
    numFaces: 1
  });
}

/* ── Preview mesh trước khi quét ─────────────── */
function _startFacePreview(video, overlay) {
  const ctx    = overlay.getContext('2d');
  const status = document.getElementById('cam-status');
  let previewRaf;
  let _lastFace = false;

  function loop() {
    if (!_faceLandmarker || video.readyState < 2) { previewRaf = requestAnimationFrame(loop); return; }
    if (_faceRafId) return;
    try {
      const r = _faceLandmarker.detectForVideo(video, performance.now());
      ctx.clearRect(0, 0, overlay.width, overlay.height);
      const found = r?.faceLandmarks?.length > 0;
      if (found) {
        _drawFaceMesh(ctx, r.faceLandmarks[0], overlay.width, overlay.height, 0.65, true);
        _drawFaceBoundingBox(ctx, r.faceLandmarks[0], overlay.width, overlay.height, true);
        if (!_lastFace) {
          status.textContent = '✅ Nhận diện khuôn mặt — Nhìn thẳng rồi bấm Bắt đầu quét';
          status.style.color = '#6ee7b7';
          _lastFace = true;
        }
      } else {
        if (_lastFace) {
          status.textContent = '🔍 Đang tìm khuôn mặt — Hãy nhìn vào camera';
          status.style.color = '#fbbf24';
          _lastFace = false;
        }
      }
    } catch(_) {}
    previewRaf = requestAnimationFrame(loop);
  }
  loop();
}

/* ── Dừng camera ──────────────────────────────── */
function stopCamera() {
  cancelAnimationFrame(_faceRafId);
  _faceRafId = null;
  if (state.mediaStream) {
    state.mediaStream.getTracks().forEach(t => t.stop());
    state.mediaStream = null;
  }
}

/* ══════════════════════════════════════════════════
   CAPTURE FACE — Face ID State Machine
   Tự động dẫn qua 3 bước: FRONT → LEFT → RIGHT
   ══════════════════════════════════════════════════ */
async function captureFace() {
  const video     = document.getElementById('video');
  const overlay   = document.getElementById('canvas-overlay');
  const resultBox = document.getElementById('face-result-box');
  const btn       = document.getElementById('btn-capture');
  const status    = document.getElementById('cam-status');
  const prompt    = document.getElementById('scan-prompt');

  // Đảm bảo AI đã load
  if (!_faceLandmarker) {
    btn.disabled    = true;
    btn.textContent = '⏳ Đang tải AI...';
    try {
      await _ensureFaceLandmarker();
    } catch(e) {
      showResultBox(resultBox, 'skip', '⚠️ AI không tải được — hãy bỏ qua bước này hoặc thử lại');
      btn.textContent = '🔄 Thử lại';
      btn.disabled    = false;
      btn.onclick     = () => captureFace();
      return;
    }
    btn.textContent = '🔍 Bắt đầu quét (3 góc tự động)';
    btn.disabled    = false;
  }

  // ── Reset UI ──────────────────────────────────
  btn.disabled    = true;
  btn.textContent = '⏳ Đang quét...';
  resultBox.className = 'result-box hidden';
  _faceSamples.length = 0;
  _sideYawSign = 0;

  // Reset ring và steps
  updateRing(0, 0);
  SCAN_STEPS.forEach(s => markStep(s.id, 'idle'));
  markStep('front', 'active');

  const ctx = overlay.getContext('2d');

  // ── State machine variables ──────────────────
  let stepIdx   = 0;
  let holdStart = null;
  const stepSamples = [[], [], []]; // samples per step

  // ── Scan loop ────────────────────────────────
  function scanLoop(ts) {
    if (stepIdx >= SCAN_STEPS.length) return;
    const step = SCAN_STEPS[stepIdx];

    let r;
    try { r = _faceLandmarker.detectForVideo(video, ts); }
    catch(_) { _faceRafId = requestAnimationFrame(scanLoop); return; }

    ctx.clearRect(0, 0, overlay.width, overlay.height);
    const lm = r?.faceLandmarks?.[0];

    if (!lm) {
      holdStart = null;
      updateRing(stepIdx, 0);
      if (prompt) prompt.textContent = step.label + ' — Đang tìm khuôn mặt...';
      status.textContent = '🔍 Không thấy khuôn mặt';
      _faceRafId = requestAnimationFrame(scanLoop);
      return;
    }

    // Draw mesh
    _drawFaceMesh(ctx, lm, overlay.width, overlay.height, 0.7, false);

    // Compute yaw
    const yaw    = computeHeadYaw(lm);
    const absYaw = Math.abs(yaw);

    // ── Determine if yaw is in range for current step ──────────────────
    let inRange;
    if (stepIdx === 0) {
      // FRONT: yaw must be near 0
      inRange = yaw >= step.yawMin && yaw <= step.yawMax;
    } else if (stepIdx === 1) {
      // SIDE 1: accept any direction, 0.10–0.45 (adaptive)
      inRange = absYaw >= 0.10 && absYaw <= 0.45;
      // Record which sign user used so step 2 can require the opposite
      if (inRange && _sideYawSign === 0) _sideYawSign = Math.sign(yaw);
    } else {
      // SIDE 2: must be opposite sign to side 1
      const correctSign = _sideYawSign !== 0 ? -_sideYawSign : null;
      inRange = absYaw >= 0.10 && absYaw <= 0.45
                && (correctSign === null || Math.sign(yaw) === correctSign);
    }

    // ── Update status label ───────────────────────────────────────────
    // Dynamic labels for side steps once direction is known
    function _sideLabel(whichStep) {
      // whichStep: 1 = side1, 2 = side2 (opposite)
      if (_sideYawSign === 0) return whichStep === 1 ? '↔ Quay nhẹ sang một bên' : '↔ Quay sang bên còn lại';
      const side1 = _sideYawSign > 0 ? 'PHẢI' : 'TRÁI';
      const side2 = _sideYawSign > 0 ? 'TRÁI' : 'PHẢI';
      return whichStep === 1
        ? `${side1 === 'TRÁI' ? '←' : '→'} Quay sang ${side1}`
        : `${side2 === 'TRÁI' ? '←' : '→'} Quay sang ${side2}`;
    }

    const activeLabel = stepIdx === 0 ? step.label
      : stepIdx === 1 ? _sideLabel(1)
      : _sideLabel(2);

    if (inRange) {
      // Collect sample
      _collectFaceSample(lm, r.faceBlendshapes?.[0]);
      stepSamples[stepIdx].push(yaw);

      if (!holdStart) holdStart = ts;
      const elapsed  = ts - holdStart;
      const progress = Math.min(1, elapsed / step.holdMs);

      updateRing(stepIdx, progress);
      status.textContent = activeLabel;
      if (prompt) {
        const pct = Math.round(progress * 100);
        prompt.textContent = progress < 1 ? `Giữ nguyên... ${pct}%` : '✓ Xong!';
      }

      if (progress >= 1) {
        // Step done
        markStep(step.id, 'done');
        stepIdx++;
        holdStart = null;

        if (stepIdx >= SCAN_STEPS.length) {
          // All done!
          updateRing(3, 0);
          status.textContent = '✅ Quét xong — Đang phân tích...';
          if (prompt) prompt.textContent = '';
          _faceRafId = null;
          ctx.clearRect(0, 0, overlay.width, overlay.height);
          stopCamera();
          _judgeFace(resultBox, btn, status);
          return;
        }

        // Next step
        markStep(SCAN_STEPS[stepIdx].id, 'active');
        const nextLabel = stepIdx === 1 ? _sideLabel(1) : _sideLabel(2);
        status.textContent = nextLabel;
        if (prompt) prompt.textContent = '';
        haptic('light');
      }
    } else {
      holdStart = null;
      updateRing(stepIdx, 0);

      // ── Clear, correct hint messages ─────────────────────────────────
      let hint = activeLabel;
      if (stepIdx === 0) {
        // FRONT step
        if (absYaw > 0.08)
          hint = '👀 Nhìn thẳng vào camera — đừng nghiêng đầu';
      } else if (stepIdx === 1) {
        // SIDE 1: need any direction, 0.10–0.45
        if (absYaw < 0.10)
          hint = '↔ Quay nhẹ đầu sang một bên (trái hoặc phải)';
        else if (absYaw > 0.45)
          hint = '↩️ Quay lại một chút — đã qua góc rồi';
      } else {
        // SIDE 2: need opposite of side 1
        if (_sideYawSign === 0 && absYaw < 0.10) {
          hint = '↔ Quay nhẹ đầu sang phía còn lại';
        } else if (_sideYawSign !== 0 && Math.sign(yaw) === _sideYawSign && absYaw >= 0.10) {
          // Same side as step 1
          const oppSide = _sideYawSign > 0 ? 'TRÁI' : 'PHẢI';
          const arrow   = _sideYawSign > 0 ? '←' : '→';
          hint = `${arrow} Quay sang ${oppSide} — phía kia nhé!`;
        } else if (absYaw < 0.10) {
          const oppSide = _sideYawSign !== 0 ? (_sideYawSign > 0 ? 'TRÁI' : 'PHẢI') : 'bên còn lại';
          const arrow   = _sideYawSign !== 0 ? (_sideYawSign > 0 ? '←' : '→') : '↔';
          hint = `${arrow} Quay sang ${oppSide} nhiều hơn`;
        } else if (absYaw > 0.45) {
          hint = '↩️ Quay lại một chút — đã qua góc rồi';
        }
      }

      status.textContent = hint;
      if (prompt) prompt.textContent = '';
    }

    _faceRafId = requestAnimationFrame(scanLoop);
  }

  _faceRafId = requestAnimationFrame(scanLoop);
}

/* ── Thu thập số liệu mỗi frame ──────────────── */
function _collectFaceSample(lm, blendshapes) {
  const g = i => lm[i];
  const faceH = Math.abs(g(FACE_LM.CHIN).y - g(FACE_LM.NOSE).y) || 0.15;
  const mouthDiff = (g(FACE_LM.MOUTH_L).y - g(FACE_LM.MOUTH_R).y) / faceH;
  const lEAR = Math.abs(g(FACE_LM.L_EYE_T).y - g(FACE_LM.L_EYE_B).y);
  const rEAR = Math.abs(g(FACE_LM.R_EYE_T).y - g(FACE_LM.R_EYE_B).y);
  const eyeRatio = lEAR / (rEAR + 1e-6);
  const browDiff = (g(FACE_LM.L_BROW).y - g(FACE_LM.R_BROW).y) / faceH;

  let smileL = 0, smileR = 0;
  if (blendshapes?.categories) {
    const bs = blendshapes.categories;
    smileL = bs.find(b => b.categoryName === 'mouthSmileLeft')?.score  || 0;
    smileR = bs.find(b => b.categoryName === 'mouthSmileRight')?.score || 0;
  }
  _faceSamples.push({ mouthDiff, eyeRatio, browDiff, smileL, smileR });
}

/* ── Phán xét sau scan ────────────────────────── */
function _judgeFace(resultBox, btn, status) {
  if (_faceSamples.length < 8) {
    showResultBox(resultBox, 'skip', '⚠️ Không đủ dữ liệu — hãy đảm bảo đủ ánh sáng và thử lại');
    btn.textContent = '🔄 Thử lại';
    btn.disabled    = false;
    btn.onclick     = () => captureFace();
    return;
  }

  const median = arr => {
    const s = [...arr].sort((a,b) => a-b);
    return s[Math.floor(s.length / 2)];
  };

  const mMouth = median(_faceSamples.map(s => s.mouthDiff));
  const mEye   = median(_faceSamples.map(s => s.eyeRatio));
  const mBrow  = median(_faceSamples.map(s => s.browDiff));
  const mSmile = Math.abs(
    median(_faceSamples.map(s => s.smileL)) -
    median(_faceSamples.map(s => s.smileR))
  );

  console.log('[Face AI]', {
    mouthDiff: mMouth.toFixed(4), eyeRatio: mEye.toFixed(3),
    browDiff: mBrow.toFixed(4),  smileAsym: mSmile.toFixed(3),
    samples: _faceSamples.length
  });

  const flags = [], details = [];

  if (Math.abs(mMouth) > FACE_THR.mouth) {
    flags.push('mouth');
    details.push(`khóe miệng bên ${mMouth > 0 ? 'TRÁI' : 'PHẢI'} xệ`);
  }
  if (mEye < (1 - FACE_THR.eye) || mEye > (1 + FACE_THR.eye)) {
    flags.push('eye');
    details.push(`mắt bên ${mEye < 1 ? 'trái' : 'phải'} mở nhỏ hơn`);
  }
  if (Math.abs(mBrow) > FACE_THR.brow) {
    flags.push('brow');
    details.push(`lông mày bên ${mBrow > 0 ? 'trái' : 'phải'} thấp hơn`);
  }
  if (mSmile > FACE_THR.smile) {
    flags.push('smile');
    details.push('nụ cười lệch một bên');
  }

  const finalScore = (flags.includes('mouth') || flags.length >= 2) ? 1 : 0;
  state.faceScore = finalScore;
  state.analysisLog.push({
    step: 'face', method: 'MediaPipe-FaceLandmarker-3angles',
    flags, mMouth, mEye, mBrow, mSmile, samples: _faceSamples.length
  });

  let resultType, resultMsg;
  if (finalScore === 0 && flags.length === 0) {
    resultType = 'ok';
    resultMsg  = '✅ Khuôn mặt đối xứng — Không phát hiện bất thường';
  } else if (finalScore === 0 && flags.length === 1) {
    resultType = 'ok';
    resultMsg  = `⚡ Có 1 dấu hiệu nhỏ: ${details[0]} — Theo dõi thêm`;
  } else {
    resultType = 'warn';
    resultMsg  = `⚠️ Phát hiện ${flags.length} dấu hiệu bất thường: ${details.join(' · ')}`;
  }

  status.textContent = '';
  showResultBox(resultBox, resultType, resultMsg);
  haptic(finalScore === 0 ? 'success' : 'heavy');

  btn.textContent = '✅ Tiếp tục →';
  btn.disabled    = false;
  btn.onclick     = () => { haptic('light'); showScreen('speech'); initMicPermission(); };
}

/* ── Bounding box ────────────────────────────── */
function _drawFaceBoundingBox(ctx, lm, W, H, faceDetected) {
  if (!faceDetected || !lm || lm.length === 0) return;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of lm) {
    const px = (1 - p.x) * W, py = p.y * H;
    if (px < minX) minX = px; if (px > maxX) maxX = px;
    if (py < minY) minY = py; if (py > maxY) maxY = py;
  }
  const padX = (maxX - minX) * 0.12, padY = (maxY - minY) * 0.08;
  const x = minX - padX, y = minY - padY;
  const bw = (maxX - minX) + padX * 2, bh = (maxY - minY) + padY * 2;
  const r  = 14;

  ctx.save();
  ctx.shadowColor = 'rgba(99,255,180,0.7)';
  ctx.shadowBlur  = 18;
  ctx.strokeStyle = 'rgba(99,255,180,0.95)';
  ctx.lineWidth   = 3;
  ctx.beginPath();
  ctx.moveTo(x+r,y); ctx.lineTo(x+bw-r,y);
  ctx.arcTo(x+bw,y,x+bw,y+r,r); ctx.lineTo(x+bw,y+bh-r);
  ctx.arcTo(x+bw,y+bh,x+bw-r,y+bh,r); ctx.lineTo(x+r,y+bh);
  ctx.arcTo(x,y+bh,x,y+bh-r,r); ctx.lineTo(x,y+r);
  ctx.arcTo(x,y,x+r,y,r); ctx.closePath();
  ctx.stroke();
  ctx.shadowBlur = 0;

  // Corner highlights
  const cLen = Math.min(bw,bh)*0.20, cW = 4.5;
  ctx.strokeStyle = '#63ffb4'; ctx.lineWidth = cW; ctx.lineCap = 'round';
  [[x+r,y,x+r+cLen,y],[x,y+r,x,y+r+cLen],
   [x+bw-r,y,x+bw-r-cLen,y],[x+bw,y+r,x+bw,y+r+cLen],
   [x+r,y+bh,x+r+cLen,y+bh],[x,y+bh-r,x,y+bh-r-cLen],
   [x+bw-r,y+bh,x+bw-r-cLen,y+bh],[x+bw,y+bh-r,x+bw,y+bh-r-cLen]
  ].forEach(([x1,y1,x2,y2]) => {
    ctx.beginPath(); ctx.moveTo(x1,y1); ctx.lineTo(x2,y2); ctx.stroke();
  });

  // Label
  const label = '✓ Đã nhận diện khuôn mặt';
  ctx.font = `bold 14px "DM Sans",sans-serif`;
  const tw = ctx.measureText(label).width;
  const lx = x+bw/2-tw/2, ly = y-10, lpad = 8;
  ctx.fillStyle = 'rgba(20,30,40,0.82)';
  ctx.beginPath();
  ctx.roundRect(lx-lpad, ly-14-3, tw+lpad*2, 24, 6);
  ctx.fill();
  ctx.fillStyle = '#63ffb4';
  ctx.shadowColor = 'rgba(99,255,180,0.6)'; ctx.shadowBlur = 8;
  ctx.fillText(label, lx, ly);
  ctx.restore();
}

/* ── Face mesh contours ──────────────────────── */
const FACE_CONTOURS = {
  lips:      [61,185,40,39,37,0,267,269,270,409,291,375,321,405,314,17,84,181,91,146,61],
  leftEye:   [33,7,163,144,145,153,154,155,133,173,157,158,159,160,161,246,33],
  rightEye:  [362,382,381,380,374,373,390,249,263,466,388,387,386,385,384,398,362],
  leftBrow:  [46,53,52,65,55,70,63,105,66,107,46],
  rightBrow: [276,283,282,295,285,300,293,334,296,336,276],
  noseBridge:[6,197,195,5,4,1,19,94,2],
  faceOval:  [10,338,297,332,284,251,389,356,454,323,361,288,397,365,379,378,400,377,
               152,148,176,149,150,136,172,58,132,93,234,127,162,21,54,103,67,109,10],
};

function _drawFaceMesh(ctx, lm, W, H, opacity=1, showStats=false) {
  const px = p => ({ x:(1-p.x)*W, y:p.y*H });
  ctx.save();
  ctx.globalAlpha = opacity;

  // Dots
  for (let i=0;i<lm.length;i++) {
    const p = px(lm[i]);
    let color = 'rgba(100,200,255,0.45)';
    if (i>=0   && i<=17)  color='rgba(251,191,36,0.7)';
    if (i>=61  && i<=96)  color='rgba(251,191,36,0.7)';
    if (i>=33  && i<=133) color='rgba(34,211,238,0.65)';
    if (i>=362 && i<=466) color='rgba(244,114,182,0.65)';
    if (i>=55  && i<=107) color='rgba(167,139,250,0.7)';
    if (i>=285 && i<=336) color='rgba(167,139,250,0.7)';
    ctx.beginPath(); ctx.arc(p.x,p.y,1.4,0,Math.PI*2);
    ctx.fillStyle=color; ctx.fill();
  }

  // Contours
  const drawContour = (indices, strokeColor, lineW=1.5) => {
    if (!indices?.length) return;
    ctx.beginPath();
    const start = px(lm[indices[0]]);
    ctx.moveTo(start.x,start.y);
    for (let i=1;i<indices.length;i++) {
      if (lm[indices[i]]) { const p=px(lm[indices[i]]); ctx.lineTo(p.x,p.y); }
    }
    ctx.strokeStyle=strokeColor; ctx.lineWidth=lineW; ctx.stroke();
  };
  drawContour(FACE_CONTOURS.faceOval,  'rgba(100,200,255,0.3)',  1);
  drawContour(FACE_CONTOURS.lips,      'rgba(251,191,36,0.85)',  2);
  drawContour(FACE_CONTOURS.leftEye,   'rgba(34,211,238,0.85)',  1.5);
  drawContour(FACE_CONTOURS.rightEye,  'rgba(244,114,182,0.85)', 1.5);
  drawContour(FACE_CONTOURS.leftBrow,  'rgba(167,139,250,0.8)',  1.5);
  drawContour(FACE_CONTOURS.rightBrow, 'rgba(167,139,250,0.8)',  1.5);
  drawContour(FACE_CONTOURS.noseBridge,'rgba(100,220,100,0.6)',  1.2);

  // Key dots
  const keyDots = [
    {idx:FACE_LM.MOUTH_L,color:'#fbbf24',r:7},{idx:FACE_LM.MOUTH_R,color:'#fbbf24',r:7},
    {idx:FACE_LM.L_EYE_T,color:'#22d3ee',r:5},{idx:FACE_LM.L_EYE_B,color:'#22d3ee',r:5},
    {idx:FACE_LM.R_EYE_T,color:'#f472b6',r:5},{idx:FACE_LM.R_EYE_B,color:'#f472b6',r:5},
    {idx:FACE_LM.L_BROW, color:'#a78bfa',r:5},{idx:FACE_LM.R_BROW, color:'#a78bfa',r:5},
  ];
  keyDots.forEach(({idx,color,r}) => {
    const p=px(lm[idx]);
    ctx.beginPath(); ctx.arc(p.x,p.y,r,0,Math.PI*2);
    ctx.fillStyle=color; ctx.fill();
    ctx.strokeStyle='#fff'; ctx.lineWidth=1.5; ctx.stroke();
  });

  // Connecting lines
  const ml=px(lm[FACE_LM.MOUTH_L]), mr=px(lm[FACE_LM.MOUTH_R]);
  ctx.beginPath(); ctx.moveTo(ml.x,ml.y); ctx.lineTo(mr.x,mr.y);
  ctx.strokeStyle='rgba(251,191,36,0.9)'; ctx.lineWidth=2; ctx.stroke();
  const lb=px(lm[FACE_LM.L_BROW]), rb=px(lm[FACE_LM.R_BROW]);
  ctx.beginPath(); ctx.moveTo(lb.x,lb.y); ctx.lineTo(rb.x,rb.y);
  ctx.strokeStyle='rgba(167,139,250,0.7)'; ctx.lineWidth=1.5; ctx.stroke();

  // Live stats during preview
  if (showStats && lm.length >= 470) {
    const faceH = Math.abs(lm[FACE_LM.CHIN].y - lm[FACE_LM.NOSE].y) || 0.15;
    const mouthDiff = Math.abs(lm[FACE_LM.MOUTH_L].y - lm[FACE_LM.MOUTH_R].y) / faceH;
    const lEAR = Math.abs(lm[FACE_LM.L_EYE_T].y - lm[FACE_LM.L_EYE_B].y);
    const rEAR = Math.abs(lm[FACE_LM.R_EYE_T].y - lm[FACE_LM.R_EYE_B].y);
    const eyeRatio = lEAR / (rEAR + 1e-6);
    const browDiff = Math.abs(lm[FACE_LM.L_BROW].y - lm[FACE_LM.R_BROW].y) / faceH;
    const mouthOk = mouthDiff < FACE_THR.mouth;
    const eyeOk   = eyeRatio >= (1-FACE_THR.eye) && eyeRatio <= (1+FACE_THR.eye);
    const browOk  = browDiff < FACE_THR.brow;

    const pad=8, lh=20, panW=175, panH=80;
    const px0=W-panW-8, py0=H-panH-8;
    ctx.fillStyle='rgba(0,0,0,0.55)';
    ctx.beginPath(); ctx.roundRect(px0,py0,panW,panH,8); ctx.fill();
    ctx.font='bold 12px monospace'; ctx.textAlign='left';
    const row=(label,val,ok,y)=>{
      ctx.fillStyle=ok?'#6ee7b7':'#fca5a5';
      ctx.fillText(`${ok?'✓':'!'} ${label}: ${val}%  ${ok?'OK':'⚠'}`,px0+pad,py0+y);
    };
    ctx.globalAlpha=0.95;
    row('Miệng',Math.round(mouthDiff*100),mouthOk,lh);
    row('Mắt',  Math.round(Math.abs(1-eyeRatio)*100),eyeOk,lh*2.2);
    row('Mày',  Math.round(browDiff*100),browOk,lh*3.4);
    ctx.globalAlpha=1;
    ctx.fillStyle='rgba(100,200,255,0.7)'; ctx.font='10px monospace';
    ctx.textAlign='right'; ctx.fillText(`${lm.length} điểm`,W-6,14);
  }

  ctx.restore();
}

function skipFace() {
  haptic('light');
  cancelAnimationFrame(_faceRafId);
  _faceRafId = null;
  stopCamera();
  state.faceScore = null;
  showScreen('speech');
  initMicPermission();
}

/* ── Pre-request mic permission ──────────────── */
async function initMicPermission() {
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio:true, video:false });
    s.getTracks().forEach(t => t.stop());
  } catch(_) {}
}

/* ═══════════════════════════════════════════════════
   STEP 2: SPEECH
   ═══════════════════════════════════════════════════ */
const RECORD_SECONDS = 6;
const SPEECH_PHRASE  = 'Hôm nay trời đẹp quá, tôi muốn đi dạo phố.';

function _normText(s) {
  return s.toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g,'')
    .replace(/[^a-z0-9\s]/g,'').replace(/\s+/g,' ').trim();
}

function _similarity(a, b) {
  const la=_normText(a), lb=_normText(b);
  if (!la || !lb) return 0;
  const m=la.length, n=lb.length;
  const dp = Array.from({length:m+1},(_,i)=>Array.from({length:n+1},(_,j)=>i||j));
  for (let i=1;i<=m;i++) for (let j=1;j<=n;j++)
    dp[i][j]=la[i-1]===lb[j-1]?dp[i-1][j-1]:1+Math.min(dp[i-1][j],dp[i][j-1],dp[i-1][j-1]);
  return 1-dp[m][n]/Math.max(m,n);
}

let _sttFinal='', _sttInterim='', _sttRecog=null;

async function startRecording() {
  const btn        = document.getElementById('btn-record');
  const timer      = document.getElementById('speech-timer');
  const timerNum   = document.getElementById('timer-count');
  const circle     = document.getElementById('timer-circle');
  const visualizer = document.getElementById('visualizer');
  const resultBox  = document.getElementById('speech-result-box');
  const subWrap    = document.getElementById('subtitle-wrap');
  const subFinal   = document.getElementById('subtitle-final');
  const subInterim = document.getElementById('subtitle-interim');
  const subMatch   = document.getElementById('subtitle-match');
  const circumference = 163;

  haptic('medium');
  _sttFinal=''; _sttInterim='';
  subFinal.textContent=''; subInterim.textContent='';
  subMatch.classList.add('hidden');
  subWrap.classList.remove('hidden');
  resultBox.className='result-box hidden';

  // Web Speech API
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (SpeechRecognition) {
    _sttRecog = new SpeechRecognition();
    _sttRecog.lang='vi-VN'; _sttRecog.interimResults=true;
    _sttRecog.continuous=true; _sttRecog.maxAlternatives=1;
    _sttRecog.onresult = e => {
      let interim='';
      for (let i=e.resultIndex;i<e.results.length;i++) {
        const t=e.results[i][0].transcript;
        if (e.results[i].isFinal) _sttFinal+=t+' '; else interim=t;
      }
      _sttInterim=interim;
      subFinal.textContent=_sttFinal; subInterim.textContent=interim;
      const sim=_similarity(_sttFinal+interim, SPEECH_PHRASE);
      const pct=Math.round(sim*100);
      if (pct>0) {
        subMatch.textContent=`Độ khớp câu mẫu: ${pct}%`;
        subMatch.classList.remove('hidden');
        subMatch.style.color=pct>=70?'#22d3ee':pct>=40?'#fbbf24':'#f87171';
      }
    };
    _sttRecog.onerror=()=>{};
    try { _sttRecog.start(); } catch(_) {}
  }

  // MediaRecorder
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio:true, video:false });
    const mimeType = ['audio/webm;codecs=opus','audio/webm','audio/ogg;codecs=opus','audio/mp4']
      .find(m => MediaRecorder.isTypeSupported(m)) || '';
    state.mediaRecorder = new MediaRecorder(stream, mimeType ? {mimeType} : {});
    state.audioChunks   = [];
    state.mediaRecorder.ondataavailable = e => { if (e.data?.size>0) state.audioChunks.push(e.data); };
    state.mediaRecorder.onstop = async () => {
      stream.getTracks().forEach(t=>t.stop());
      if (_sttRecog) { try { _sttRecog.stop(); } catch(_) {} }
      timer.classList.add('hidden');
      visualizer.classList.remove('active');
      btn.textContent='🤖 AI đang phân tích giọng nói...'; btn.disabled=true;
      const transcript = (_sttFinal+_sttInterim).trim();
      const blob = new Blob(state.audioChunks, { type: state.mediaRecorder.mimeType||'audio/webm' });
      const [acousticScore, aiResult] = await Promise.all([
        analyzeAudio(blob, transcript),
        analyzeSpeechWithAI(transcript)
      ]);
      const finalScore = (acousticScore===1 || aiResult.score===1) ? 1 : 0;
      state.speechScore = finalScore;
      state.analysisLog.push({ step:'speech', transcript, acoustic:acousticScore, ai:aiResult });
      let msg, type;
      if (!transcript && acousticScore===1) {
        type='warn'; msg='⚠️ Không phát hiện giọng nói — có thể không nói được hoặc giọng quá nhỏ';
      } else if (finalScore===0) {
        type='ok'; msg=`✅ Giọng nói bình thường${transcript?` — "${transcript.slice(0,40)}${transcript.length>40?'...':''}"` : ''}`;
      } else {
        const issues=aiResult.issues?.length ? aiResult.issues.join(', ') : 'bất thường acoustic';
        type='warn'; msg=`⚠️ Phát hiện: ${issues}`;
      }
      showResultBox(resultBox, type, msg);
      haptic(finalScore===0?'success':'heavy');
      btn.textContent='✅ Tiếp tục →'; btn.disabled=false;
      btn.onclick=()=>{ haptic('light'); showScreen('arm'); };
    };
    state.mediaRecorder.start(200);
    visualizer.classList.add('active');
    timer.classList.remove('hidden');
    btn.textContent='🔴 Đang ghi âm...'; btn.classList.add('recording'); btn.disabled=true;
    let seconds=RECORD_SECONDS; timerNum.textContent=seconds;
    circle.style.strokeDashoffset=0;
    const iv=setInterval(()=>{
      seconds--; timerNum.textContent=seconds;
      circle.style.strokeDashoffset=circumference*(1-seconds/RECORD_SECONDS);
      if (seconds<=0) {
        clearInterval(iv); btn.classList.remove('recording');
        if (state.mediaRecorder?.state!=='inactive') state.mediaRecorder.stop();
      }
    },1000);
  } catch (err) {
    console.error('Mic error:', err);
    if (_sttRecog) try { _sttRecog.stop(); } catch(_) {}
    showResultBox(resultBox,'skip','🎤 Không truy cập được micro — bỏ qua bước này');
    state.speechScore=null;
    btn.textContent='Tiếp tục →'; btn.disabled=false;
    btn.onclick=()=>{ haptic('light'); showScreen('arm'); };
  }
}

async function analyzeAudio(blob, transcript) {
  try {
    const arrayBuffer = await blob.arrayBuffer();
    const audioCtx    = new (window.AudioContext||window.webkitAudioContext)();
    const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);
    await audioCtx.close();
    const data=audioBuffer.getChannelData(0), duration=audioBuffer.duration;
    let sumSq=0; for (let i=0;i<data.length;i++) sumSq+=data[i]*data[i];
    const rms=Math.sqrt(sumSq/data.length);
    let zcr=0; for (let i=1;i<data.length;i++) if((data[i]>=0)!==(data[i-1]>=0)) zcr++;
    const zcrRate=zcr/duration;
    let silentSamples=0; for (let i=0;i<data.length;i++) if(Math.abs(data[i])<0.012) silentSamples++;
    const silenceRatio=silentSamples/data.length;
    const frameSize=Math.floor(audioBuffer.sampleRate*0.05);
    const frameEnergies=[];
    for (let f=0;f<data.length-frameSize;f+=frameSize) {
      let e=0; for (let j=f;j<f+frameSize;j++) e+=data[j]*data[j];
      frameEnergies.push(e/frameSize);
    }
    const meanE=frameEnergies.reduce((a,b)=>a+b,0)/frameEnergies.length;
    const varE =frameEnergies.reduce((a,b)=>a+Math.pow(b-meanE,2),0)/frameEnergies.length;
    const cvE  =Math.sqrt(varE)/(meanE+1e-9);
    let abnormal=0;
    if (rms<0.008 && !transcript)     abnormal+=3;
    if (rms<0.012)                     abnormal++;
    if (silenceRatio>0.85 && !transcript) abnormal+=2;
    else if (silenceRatio>0.72)        abnormal++;
    if (zcrRate>190)                   abnormal++;
    if (duration<1.5)                  abnormal++;
    if (cvE>4.5)                       abnormal++;
    return abnormal>=2 ? 1 : 0;
  } catch(err) { console.error('Audio analysis error:',err); return 0; }
}

async function analyzeSpeechWithAI(transcript) {
  if (!transcript || transcript.trim().length<3) return { score:0, issues:[] };
  try {
    const similarity=_similarity(transcript, SPEECH_PHRASE);
    const prompt=`Bạn là bác sĩ thần kinh học. Phân tích đoạn text sau đây được nhận diện từ giọng nói của bệnh nhân đang đọc câu: "${SPEECH_PHRASE}"\n\nText nhận diện được: "${transcript}"\nĐộ khớp với câu mẫu: ${Math.round(similarity*100)}%\n\nHãy phân tích xem người này có dấu hiệu bất thường về giọng nói liên quan đến đột quỵ không:\n- Nói ngọng (dysarthria): phát âm sai nhiều từ\n- Nói líu (slurred speech): các từ bị chạy vào nhau\n- Bỏ từ, mất từ (aphasia): thiếu nhiều từ so với câu mẫu\n\nTrả lời JSON duy nhất (không có markdown):\n{"abnormal": true/false, "issues": ["danh sách vấn đề bằng tiếng Việt"], "confidence": 0-1}`;
    const response = await fetch('https://api.anthropic.com/v1/messages',{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({ model:'claude-sonnet-4-20250514', max_tokens:200, messages:[{role:'user',content:prompt}] })
    });
    if (!response.ok) throw new Error('API error');
    const data=await response.json();
    const text=data.content?.[0]?.text||'{}';
    const json=JSON.parse(text.replace(/```json|```/g,'').trim());
    return { score:json.abnormal?1:0, issues:json.issues||[], confidence:json.confidence||0 };
  } catch(err) {
    console.warn('[SpeechAI] fallback:', err.message);
    const sim=_similarity(transcript, SPEECH_PHRASE);
    if (sim<0.35 && transcript.length>5)
      return { score:1, issues:['phát âm lệch nhiều so với câu mẫu'], confidence:0.5 };
    return { score:0, issues:[] };
  }
}

function skipSpeech() {
  haptic('light');
  if (_sttRecog) try { _sttRecog.stop(); } catch(_) {}
  if (state.mediaRecorder?.state!=='inactive') state.mediaRecorder?.stop();
  state.speechScore=null;
  document.getElementById('subtitle-wrap').classList.add('hidden');
  showScreen('arm');
}

/* ═══════════════════════════════════════════════════
   STEP 3: ARM TEST
   ═══════════════════════════════════════════════════ */
function _waitForMediaPipe(timeoutMs=15000) {
  return new Promise((resolve,reject)=>{
    if (window._mpReady) return resolve();
    const start=Date.now();
    const iv=setInterval(()=>{
      if (window._mpReady) { clearInterval(iv); resolve(); }
      else if (Date.now()-start>timeoutMs) { clearInterval(iv); reject(new Error('MediaPipe timeout')); }
    },100);
  });
}

function _waitForModels(timeoutMs=20000) {
  return new Promise(resolve=>{
    if (window._mpModelsReady) return resolve();
    const start=Date.now();
    const iv=setInterval(()=>{
      if (window._mpModelsReady||Date.now()-start>timeoutMs) { clearInterval(iv); resolve(); }
    },200);
  });
}

const ARM_LM = { LEFT_WRIST:15, RIGHT_WRIST:16, LEFT_SHOULDER:11, RIGHT_SHOULDER:12 };
const ARM_THRESHOLD=0.07, ARM_SECONDS=10;
let _poseLandmarker=null, _armStream=null, _armRafId=null, _armCountIv=null;
const _wristHistory={ left:[], right:[] };

async function startArmTest() {
  haptic('medium');
  document.getElementById('arm-start-group').classList.add('hidden');
  document.getElementById('arm-instruction').classList.add('hidden');
  const statusEl  = document.getElementById('arm-ai-text');
  const resultBox = document.getElementById('arm-result-box');
  const camWrap   = document.getElementById('arm-camera-wrap');
  const video     = document.getElementById('arm-video');
  const canvas    = document.getElementById('arm-canvas');
  const countdown = document.getElementById('arm-countdown');
  const timerNum  = document.getElementById('arm-timer-num');
  const progress  = document.getElementById('arm-progress');
  const answerGrp = document.getElementById('arm-answer-group');
  resultBox.className='result-box hidden';
  _wristHistory.left=[]; _wristHistory.right=[];
  statusEl.textContent='⏳ Đang mở camera...';
  try {
    _armStream = await navigator.mediaDevices.getUserMedia({ video:{facingMode:'user',width:{ideal:640},height:{ideal:480}},audio:false });
    video.srcObject=_armStream; await video.play();
  } catch(err) { _showArmFallback(statusEl,answerGrp,'camera'); return; }
  await new Promise(r=>{ video.onloadedmetadata=r; });
  canvas.width=video.videoWidth||640; canvas.height=video.videoHeight||480;
  camWrap.style.display='block';
  statusEl.textContent='⏳ Đang tải AI nhận diện tư thế...';
  try {
    if (window._preloadedPoseLM) {
      _poseLandmarker=window._preloadedPoseLM;
    } else {
      await _waitForModels(20000);
      if (window._preloadedPoseLM) { _poseLandmarker=window._preloadedPoseLM; }
      else {
        await _waitForMediaPipe(15000);
        const {PoseLandmarker,FilesetResolver}=window;
        const vision=window._mpVision||await FilesetResolver.forVisionTasks('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm');
        _poseLandmarker=await PoseLandmarker.createFromOptions(vision,{
          baseOptions:{modelAssetPath:'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task',delegate:'GPU'},
          runningMode:'VIDEO',numPoses:1
        });
      }
    }
  } catch(err) { _showArmFallback(statusEl,answerGrp,'ai'); return; }
  statusEl.textContent='✅ AI sẵn sàng — Giơ cả 2 tay lên!';
  countdown.classList.remove('hidden');
  let sec=ARM_SECONDS; timerNum.textContent=sec; progress.style.width='100%';
  _armCountIv=setInterval(()=>{
    sec--; timerNum.textContent=sec; progress.style.width=(sec/ARM_SECONDS*100)+'%';
    if (sec===5||sec===3) haptic('light');
    if (sec<=0) {
      haptic('heavy'); clearInterval(_armCountIv); cancelAnimationFrame(_armRafId);
      countdown.classList.add('hidden'); _stopArmCamera(); _judgeArmDrop(statusEl,resultBox,answerGrp);
    }
  },1000);
  const ctx=canvas.getContext('2d');
  function detectLoop() {
    if (!_poseLandmarker||video.readyState<2) { _armRafId=requestAnimationFrame(detectLoop); return; }
    ctx.save(); ctx.translate(canvas.width,0); ctx.scale(-1,1);
    ctx.drawImage(video,0,0,canvas.width,canvas.height); ctx.restore();
    let results;
    try { results=_poseLandmarker.detectForVideo(video,performance.now()); }
    catch(_) { _armRafId=requestAnimationFrame(detectLoop); return; }
    if (results?.landmarks?.length>0) {
      const lm=results.landmarks[0];
      const lW=lm[ARM_LM.LEFT_WRIST],rW=lm[ARM_LM.RIGHT_WRIST];
      const lS=lm[ARM_LM.LEFT_SHOULDER],rS=lm[ARM_LM.RIGHT_SHOULDER];
      if (lW&&lS) _wristHistory.left.push(lS.y-lW.y);
      if (rW&&rS) _wristHistory.right.push(rS.y-rW.y);
      _drawArmSkeleton(ctx,lm,canvas);
    }
    _armRafId=requestAnimationFrame(detectLoop);
  }
  _armRafId=requestAnimationFrame(detectLoop);
}

function _judgeArmDrop(statusEl,resultBox,answerGrp) {
  const avg=arr=>arr.length?arr.reduce((a,b)=>a+b,0)/arr.length:null;
  const lAvg=avg(_wristHistory.left), rAvg=avg(_wristHistory.right);
  if (lAvg===null||rAvg===null||(_wristHistory.left.length+_wristHistory.right.length)<10) {
    statusEl.textContent='⚠️ Không đủ dữ liệu — hãy xác nhận thủ công';
    answerGrp.classList.remove('hidden'); return;
  }
  const diff=lAvg-rAvg;
  let resultType,resultMsg,droppedSide=null;
  if (Math.abs(diff)<ARM_THRESHOLD) {
    resultType='ok'; resultMsg='✅ AI: Cả 2 tay giữ vững — Bình thường'; state.armScore=0;
  } else if (diff<0) {
    resultType='warn'; resultMsg='⚠️ AI: Tay TRÁI có dấu hiệu rớt xuống'; droppedSide='trái'; state.armScore=1;
  } else {
    resultType='warn'; resultMsg='⚠️ AI: Tay PHẢI có dấu hiệu rớt xuống'; droppedSide='phải'; state.armScore=1;
  }
  state.analysisLog.push({step:'arm',method:'MediaPipe-Pose',lAvg,rAvg,diff,droppedSide});
  showResultBox(resultBox,resultType,resultMsg);
  haptic(state.armScore===0?'success':'heavy');
  answerGrp.classList.remove('hidden');
}

function _drawArmSkeleton(ctx,lm,canvas) {
  const W=canvas.width,H=canvas.height;
  [[ARM_LM.LEFT_SHOULDER,ARM_LM.LEFT_WRIST],[ARM_LM.RIGHT_SHOULDER,ARM_LM.RIGHT_WRIST]].forEach(([a,b])=>{
    const pA=lm[a],pB=lm[b]; if(!pA||!pB) return;
    ctx.beginPath(); ctx.moveTo((1-pA.x)*W,pA.y*H); ctx.lineTo((1-pB.x)*W,pB.y*H);
    ctx.strokeStyle='rgba(255,255,255,0.55)'; ctx.lineWidth=3; ctx.stroke();
  });
  [{idx:ARM_LM.LEFT_SHOULDER,color:'#22d3ee'},{idx:ARM_LM.LEFT_WRIST,color:'#22d3ee'},
   {idx:ARM_LM.RIGHT_SHOULDER,color:'#f472b6'},{idx:ARM_LM.RIGHT_WRIST,color:'#f472b6'}
  ].forEach(({idx,color})=>{
    const p=lm[idx]; if(!p) return;
    const x=(1-p.x)*W,y=p.y*H;
    ctx.beginPath(); ctx.arc(x,y,10,0,Math.PI*2);
    ctx.fillStyle=color; ctx.fill(); ctx.strokeStyle='#fff'; ctx.lineWidth=2; ctx.stroke();
  });
  [{idx:ARM_LM.LEFT_WRIST,label:'✋ TRÁI',color:'#22d3ee'},{idx:ARM_LM.RIGHT_WRIST,label:'✋ PHẢI',color:'#f472b6'}]
  .forEach(({idx,label,color})=>{
    const p=lm[idx]; if(!p) return;
    ctx.fillStyle=color; ctx.font='bold 13px DM Sans,sans-serif'; ctx.textAlign='center';
    ctx.fillText(label,(1-p.x)*W,p.y*H-18);
  });
}

function _stopArmCamera() {
  cancelAnimationFrame(_armRafId);
  if (_armStream) { _armStream.getTracks().forEach(t=>t.stop()); _armStream=null; }
}

function _showArmFallback(statusEl,answerGrp,reason) {
  _stopArmCamera();
  statusEl.textContent = reason==='camera'
    ? '❌ Không truy cập được camera — hãy xác nhận thủ công'
    : '⚠️ AI không khởi động được — hãy xác nhận thủ công';
  answerGrp.classList.remove('hidden');
}

function submitArm(failed) {
  haptic(failed?'heavy':'success');
  _stopArmCamera(); clearInterval(_armCountIv); cancelAnimationFrame(_armRafId);
  state.armScore=failed?1:0;
  showResult();
}

/* ═══════════════════════════════════════════════════
   FINAL RESULT
   ═══════════════════════════════════════════════════ */
function showResult() {
  showScreen('result');
  const scores=[state.faceScore,state.speechScore,state.armScore];
  const abnormalCount=scores.filter(s=>s===1).length;

  function bdVal(score) {
    if (score===null) return {text:'Bỏ qua',cls:'skip'};
    return score===0 ? {text:'✅ Bình thường',cls:'ok'} : {text:'⚠️ Bất thường',cls:'warn'};
  }
  const [fv,sv,av]=[bdVal(state.faceScore),bdVal(state.speechScore),bdVal(state.armScore)];
  ['face','speech','arm'].forEach((key,i)=>{
    const val=[fv,sv,av][i], el=document.getElementById('bd-'+key+'-val');
    el.textContent=val.text; el.className='bd-val '+val.cls;
  });
  ['result-emergency','result-warning','result-ok'].forEach(id=>document.getElementById(id).classList.add('hidden'));

  const ADVICE={
    3:'🚨 TÌNH TRẠNG KHẨN CẤP! Đây gần như chắc chắn là một cơn đột quỵ. Mỗi phút trôi qua, hàng triệu tế bào não sẽ chết đi. Đừng chần chừ — di chuyển đến bệnh viện có chuyên khoa đột quỵ ngay. Thời gian là Não!',
    2:'⚠️ CẢNH BÁO NGUY HIỂM! Tỷ lệ đột quỵ lúc này trên 70%. Tuyệt đối không tự lái xe. Hãy gọi ngay người thân hoặc cấp cứu 115.',
    1:'⚡ ĐỪNG CHỦ QUAN! Nguy cơ bắt đầu cơn đột quỵ vẫn rất cao. Hãy ngồi nghỉ, nới lỏng quần áo và nhờ người thân theo dõi. Nếu không cải thiện sau 5 phút, hãy đến cơ sở y tế.',
  };

  if (abnormalCount>=2) {
    haptic('heavy');
    document.getElementById('result-emergency').classList.remove('hidden');
    document.getElementById('abnormal-count').textContent=abnormalCount+' dấu hiệu bất thường';
    const advEl=document.getElementById('result-advice');
    if (advEl) advEl.textContent=ADVICE[Math.min(abnormalCount,3)]||ADVICE[3];
  } else if (abnormalCount===1) {
    haptic('medium');
    document.getElementById('result-warning').classList.remove('hidden');
    document.getElementById('warning-count').textContent='1 dấu hiệu';
    const advEl=document.getElementById('result-advice-warn');
    if (advEl) advEl.textContent=ADVICE[1];
  } else {
    haptic('success');
    document.getElementById('result-ok').classList.remove('hidden');
  }
  console.log('[FAST-AI Analysis Log]', state.analysisLog);
}

/* ═══════════════════════════════════════════════════
   RESTART
   ═══════════════════════════════════════════════════ */
function restartApp() {
  haptic('light');
  Object.assign(state,{faceScore:null,speechScore:null,armScore:null,mediaStream:null,mediaRecorder:null,audioChunks:[],armInterval:null,analysisLog:[]});
  _stopArmCamera(); clearInterval(_armCountIv);
  _wristHistory.left=[]; _wristHistory.right=[];
  _faceSamples.length = 0;
  _sideYawSign = 0;

  ['face-result-box','speech-result-box'].forEach(id=>{document.getElementById(id).className='result-box hidden';});
  const capBtn=document.getElementById('btn-capture');
  capBtn.disabled=true; capBtn.textContent='🔍 Bắt đầu quét (3 góc tự động)'; capBtn.onclick=captureFace; capBtn.classList.remove('ready');
  const recBtn=document.getElementById('btn-record');
  recBtn.textContent='🎙️ Bắt đầu ghi âm'; recBtn.onclick=startRecording; recBtn.disabled=false; recBtn.classList.remove('recording');
  document.getElementById('speech-timer').classList.add('hidden');
  document.getElementById('visualizer').classList.remove('active');
  document.getElementById('arm-countdown').classList.add('hidden');
  document.getElementById('arm-start-group').classList.remove('hidden');
  document.getElementById('arm-answer-group').classList.add('hidden');
  document.getElementById('arm-instruction').classList.remove('hidden');
  document.getElementById('arm-camera-wrap').style.display='none';
  document.getElementById('arm-result-box').className='result-box hidden';
  document.getElementById('arm-ai-text').textContent='Nhấn bắt đầu để mở camera AI';
  document.getElementById('arm-progress').style.width='100%';

  // Reset ring
  updateRing(0, 0);
  SCAN_STEPS.forEach(s => markStep(s.id, 'idle'));
  const ringEl=document.getElementById('face-ring-fill');
  if (ringEl) { ringEl.style.stroke='#00d4ff'; ringEl.style.strokeDashoffset=RING_CIRCUM; }

  const camStatus=document.getElementById('cam-status');
  camStatus.textContent='Đang khởi động camera...'; camStatus.style.color='';
  const sp=document.getElementById('scan-prompt');
  if (sp) sp.textContent='';
  const overlay=document.getElementById('canvas-overlay');
  if (overlay) overlay.getContext('2d').clearRect(0,0,overlay.width,overlay.height);

  showScreen('intro');
}

/* ═══════════════════════════════════════════════════
   UTILS
   ═══════════════════════════════════════════════════ */
function showResultBox(el,type,message) { el.className='result-box '+type; el.textContent=message; }

/* ─── Init ──────────────────────────────────────── */
document.addEventListener('DOMContentLoaded', () => {
  const hasCam   = !!navigator.mediaDevices?.getUserMedia;
  const permsNote = document.querySelector('.need-perms');
  if (!hasCam && permsNote)
    permsNote.textContent='⚠️ Trình duyệt không hỗ trợ camera. Vui lòng dùng Chrome hoặc Safari.';

  const preloadEl = document.getElementById('preload-status');
  const btnStart  = document.querySelector('.btn-start');

  if (preloadEl) {
    // Hiển thị ngay trạng thái đang tải
    preloadEl.textContent = '⏳ Đang tải AI model (~30MB)...';
    preloadEl.style.color = '';

    // Sau 3 giây nếu chưa xong → nhắc người dùng có thể bấm ngay
    const hintTimer = setTimeout(() => {
      if (!window._mpModelsReady) {
        preloadEl.textContent = '⏳ Đang tải AI model... (Có thể bấm bắt đầu ngay!)';
        preloadEl.style.color = '#fbbf24';
        if (btnStart) btnStart.classList.add('ready-glow');
      }
    }, 3000);

    const iv = setInterval(() => {
      if (window._mpModelsReady) {
        clearTimeout(hintTimer);
        preloadEl.textContent = '✅ AI model sẵn sàng — Bấm bắt đầu!';
        preloadEl.style.color = '#6ee7b7';
        if (btnStart) btnStart.classList.remove('ready-glow');
        clearInterval(iv);
      } else if (window._mpReady) {
        // Module đã import xong, đang tải file .task
        if (!preloadEl.textContent.includes('Có thể')) {
          preloadEl.textContent = '⏳ Đang tải model AI (~30MB lần đầu)...';
        }
      }
      // Nếu _mpReady chưa set → giữ nguyên text ban đầu (module đang import)
    }, 500);

    // Timeout 10 giây (thay vì 30) → cho phép bắt đầu ngay
    setTimeout(() => {
      clearInterval(iv);
      clearTimeout(hintTimer);
      if (!window._mpModelsReady) {
        preloadEl.textContent = '⚠️ AI chưa tải xong — Vẫn có thể bắt đầu, AI sẽ tải khi dùng';
        preloadEl.style.color = '#fbbf24';
        if (btnStart) btnStart.classList.add('ready-glow');
      }
    }, 10000);
  }
  console.log('[FAST-AI v3.0] Ready');
});

/* ═══════════════════════════════════════════════════
   HOSPITAL FINDER
   ═══════════════════════════════════════════════════ */
let _allNearbyHospitals=[], _activeHangFilter='all', _activeLoaiFilter='all', _hospSearchQ='', _hospPage=0;
const HOSP_PAGE_SIZE=20;

function openHospitalScreen() {
  showScreen('hospital'); haptic('light');
  _hospPage=0; _hospSearchQ='';
  const si=document.getElementById('hosp-search-input');
  if (si) si.value='';
  _loadHospitals();
}

function _loadHospitals() {
  const gpsText  = document.getElementById('gps-text');
  const gpsIcon  = document.getElementById('gps-icon');
  const subtitle = document.getElementById('hospital-subtitle');
  const filterBar= document.getElementById('hosp-filter-bar');
  const list     = document.getElementById('hospital-list');
  list.innerHTML='<div class="hosp-loading"><span class="hosp-spin">📡</span><br>Đang xác định vị trí GPS...</div>';
  filterBar.style.display='none';
  if (!navigator.geolocation) {
    gpsIcon.textContent='❌'; gpsText.textContent='Trình duyệt không hỗ trợ GPS';
    _showHospitalsFallback(list,subtitle,filterBar); return;
  }
  navigator.geolocation.getCurrentPosition(
    (pos)=>{
      const {latitude:lat,longitude:lng,accuracy}=pos.coords;
      gpsIcon.textContent='✅'; gpsText.textContent=`${lat.toFixed(4)}, ${lng.toFixed(4)}  ±${Math.round(accuracy)}m`;
      const nearby50=findNearestHospitals(lat,lng,HOSPITALS_DB.length).filter(h=>h.dist!==undefined&&h.dist<=50);
      const nearby100=findNearestHospitals(lat,lng,HOSPITALS_DB.length).filter(h=>h.dist!==undefined&&h.dist<=100);
      _allNearbyHospitals=nearby50.length>=3?nearby50:nearby100;
      const radius=nearby50.length>=3?50:100;
      subtitle.textContent=`${_allNearbyHospitals.length} bệnh viện trong ${radius}km — gần nhất trước`;
      filterBar.style.display='flex'; _hospPage=0; _applyFiltersAndRender();
    },
    (err)=>{
      gpsIcon.textContent='⚠️';
      const msgs={1:'Chưa cấp quyền GPS',2:'Không xác định được vị trí',3:'Hết thời gian GPS'};
      gpsText.textContent=(msgs[err.code]||'Lỗi GPS')+' — hiển thị theo hạng';
      _showHospitalsFallback(list,subtitle,filterBar);
    },
    {enableHighAccuracy:true,timeout:10000,maximumAge:60000}
  );
}

function findNearestHospitals(lat,lng,n) {
  return HOSPITALS_DB
    .filter(h=>h.lat&&h.lng)
    .map(h=>({...h,dist:haversineKm(lat,lng,h.lat,h.lng)}))
    .sort((a,b)=>a.dist-b.dist)
    .slice(0,n);
}

function haversineKm(lat1,lng1,lat2,lng2) {
  const R=6371,dLat=(lat2-lat1)*Math.PI/180,dLng=(lng2-lng1)*Math.PI/180;
  const a=Math.sin(dLat/2)**2+Math.cos(lat1*Math.PI/180)*Math.cos(lat2*Math.PI/180)*Math.sin(dLng/2)**2;
  return R*2*Math.atan2(Math.sqrt(a),Math.sqrt(1-a));
}

function _showHospitalsFallback(list,subtitle,filterBar) {
  const rankOrder={dac_biet:0,hang_1:1,hang_2:2,hang_3:3};
  _allNearbyHospitals=[...HOSPITALS_DB].sort((a,b)=>rankOrder[a.hang]-rankOrder[b.hang]);
  subtitle.textContent=`${HOSPITALS_DB.length} bệnh viện toàn quốc (bật GPS để xem gần bạn)`;
  filterBar.style.display='flex'; _hospPage=0; _applyFiltersAndRender();
}

function hospSearch(val) { _hospSearchQ=val.trim().toLowerCase(); _hospPage=0; _applyFiltersAndRender(); }

function filterHospitals(btn,type,value) {
  btn.closest('.hf-group').querySelectorAll('.hf-btn').forEach(b=>b.classList.remove('active'));
  btn.classList.add('active');
  if (type==='hang') _activeHangFilter=value; else _activeLoaiFilter=value;
  _hospPage=0; _applyFiltersAndRender();
}

function _applyFiltersAndRender() {
  let list=_allNearbyHospitals;
  if (_activeHangFilter!=='all') list=list.filter(h=>h.hang===_activeHangFilter);
  if (_activeLoaiFilter!=='all') list=list.filter(h=>h.loai===_activeLoaiFilter);
  if (_hospSearchQ) list=list.filter(h=>
    h.ten.toLowerCase().includes(_hospSearchQ)||
    h.diachi.toLowerCase().includes(_hospSearchQ)||
    h.tinh.toLowerCase().includes(_hospSearchQ));
  _renderHospitalList(document.getElementById('hospital-list'),list);
}

function loadMoreHospitals() { _hospPage++; _applyFiltersAndRender(); }

function _renderHospitalList(container,hospitals) {
  if (!hospitals.length) {
    container.innerHTML='<div class="hosp-empty">😔 Không tìm thấy bệnh viện phù hợp.<br><small>Thử mở rộng bán kính hoặc tìm kiếm theo tỉnh.</small></div>';
    return;
  }
  const total=hospitals.length, maxShow=(_hospPage+1)*HOSP_PAGE_SIZE, slice=hospitals.slice(0,maxShow);
  const hangCls={dac_biet:'hang-db',hang_1:'hang-1',hang_2:'hang-2',hang_3:'hang-3'};
  const loaiCls={nha_nuoc:'loai-nn',tu_nhan:'loai-tn',quoc_te:'loai-qt'};
  const cards=slice.map((h,idx)=>{
    const nearestTag=(idx===0&&h.dist!==undefined)?'<span class="tag-nearest">⚡ GẦN NHẤT</span>':'';
    const webHref=h.website?(h.website.startsWith('http')?h.website:'https://'+h.website):'';
    const phoneBtn=h.phone&&h.phone.trim()
      ?`<a href="tel:${h.phone.replace(/[\s.-]/g,'')}" class="btn-call" onclick="haptic('heavy')">📞 Gọi ngay<br><span class="call-num">${h.phone}</span></a>`
      :`<a href="https://www.google.com/search?q=${encodeURIComponent(h.ten+' số điện thoại')}" target="_blank" class="btn-call btn-call-search" onclick="haptic('light')">🔍 Tìm số điện thoại</a>`;
    const addrParts=[];
    if (h.diachi&&h.diachi.trim()&&h.diachi!=='Khong ro') addrParts.push(h.diachi.trim());
    if (h.tinh&&h.tinh.trim()&&h.tinh!=='Khong ro')   addrParts.push(h.tinh.trim());
    const addrQuery=addrParts.length?addrParts.join(', '):h.ten;
    const fullSearch=h.ten+', '+addrQuery;
    const mapsSearch='https://www.google.com/maps/search/?api=1&query='+encodeURIComponent(fullSearch);
    const mapsDir   ='https://www.google.com/maps/dir/?api=1&destination='+encodeURIComponent(addrQuery)+'&travelmode=driving';
    return `<div class="hosp-card ${idx===0&&h.dist!==undefined?'hosp-card-nearest':''}">
      <div class="hosp-card-top"><div class="hosp-rank-badges">
        ${nearestTag}
        <span class="badge ${hangCls[h.hang]||''}">${HANG_LABEL[h.hang]||h.hang}</span>
        <span class="badge ${loaiCls[h.loai]||''}">${LOAI_LABEL[h.loai]||h.loai}</span>
      </div></div>
      <div class="hosp-name">${h.ten}</div>
      <div class="hosp-addr">📌 ${h.diachi||'—'}</div>
      <div class="hosp-addr" style="font-size:12px;opacity:0.7">📍 ${h.tinh||''}</div>
      <div class="hosp-meta">
        <span>🛏 ${h.giuong>=100?h.giuong.toLocaleString()+' giường':'Không rõ'}</span>
        ${webHref?`<a href="${webHref}" target="_blank" class="hosp-web">🌐 Website</a>`:''}
      </div>
      <div class="hosp-actions">
        ${phoneBtn}
        <a href="${mapsSearch}" target="_blank" class="btn-map btn-map-search" onclick="haptic('light')">📍 Xem bản đồ</a>
        <a href="${mapsDir}"   target="_blank" class="btn-map btn-map-dir"    onclick="haptic('medium')">🧭 Chỉ đường</a>
      </div>
    </div>`;
  }).join('');
  const loadMoreBtn=maxShow<total
    ?`<button class="btn-load-more" onclick="loadMoreHospitals()">Xem thêm ${Math.min(HOSP_PAGE_SIZE,total-maxShow)} / còn ${total-maxShow} bệnh viện</button>`
    :`<div class="hosp-end">✅ Đã hiển thị tất cả ${total} bệnh viện</div>`;
  container.innerHTML=`<div class="hosp-count">Tìm thấy <strong>${total}</strong> bệnh viện</div>`+cards+loadMoreBtn;
}

