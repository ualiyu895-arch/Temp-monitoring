/* =========================================================================
   THERMA·WATCH
   Dual-channel temperature monitor — simulation + manual entry.

   Alert behaviour:
   - Ambient channel: alarm (siren) fires automatically once ambient
     temperature rises above normal room temperature (25.0°C).
   - Body channel: alarm (urgent beeping) fires automatically once body
     temperature rises above 37.0°C (low-grade fever threshold).
   Both alarms are continuous while the condition holds, and stop
   automatically once the reading drops back to normal or monitoring
   is paused.

   IMPORTANT — read before wiring to real hardware:
   Browsers do not expose a standard API for body or ambient temperature
   sensors. This file drives the UI from either (a) a bounded random-walk
   simulator, or (b) manual slider/number input. To use a real sensor,
   replace the `stepSimulation()` calls with values read from your hardware
   bridge (e.g. Web Bluetooth GATT Health Thermometer service, a Web
   Serial connection to a microcontroller, or a polling fetch to a local
   sensor API) and assign them to `state.bodyTemp` / `state.ambientTemp`
   before calling `render()` and `checkThreshold()`.
   ========================================================================= */

(function () {
  'use strict';

  // ---- Constants ---------------------------------------------------------
  const BODY_THRESHOLD    = 37.0;   // °C — low-grade fever alert
  const AMBIENT_THRESHOLD = 25.0;   // °C — above normal room temperature

  const TICK_MS      = 500;          // simulation / render tick
  const HISTORY_SECS = 60;
  const HISTORY_LEN  = Math.round((HISTORY_SECS * 1000) / TICK_MS);

  const BODY_MIN = 30, BODY_MAX = 42;
  const AMBIENT_MIN = 0, AMBIENT_MAX = 50;
  const CHART_MIN = 5, CHART_MAX = 45;

  const BASE_BODY_MEAN = 36.6;        // typical resting body temperature
  const BASE_AMBIENT_MEAN = 22.0;     // typical comfortable room temperature
  const HEAT_TEST_BODY_MEAN = 39.0;
  const HEAT_TEST_AMBIENT_MEAN = 33.0;
  const HEAT_TEST_DURATION_MS = 14000;

  const BODY_ALARM_INTERVAL_MS = 900;
  const SIREN_SWEEP_MS = 600;

  // ---- State --------------------------------------------------------------
  const state = {
    mode: 'sim',            // 'sim' | 'manual'
    paused: false,
    speed: 2,                // 1..5
    bodyTemp: BASE_BODY_MEAN,
    ambientTemp: BASE_AMBIENT_MEAN,
    bodyAlert: false,
    ambientAlert: false,
    acknowledged: false,
    heatTestActive: false,
    bodyAlarmActive: false,
    sirenActive: false,
  };

  const bodyHistory = new Array(HISTORY_LEN).fill(state.bodyTemp);
  const ambientHistory = new Array(HISTORY_LEN).fill(state.ambientTemp);

  let tickHandle = null;
  let heatTestTimer = null;

  // Audio nodes
  let audioCtx = null;
  let bodyAlarmInterval = null;
  let sirenOsc = null;
  let sirenGain = null;
  let sirenInterval = null;

  // ---- DOM refs (populated on init) ---------------------------------------
  let el = {};

  // ---- Utilities ------------------------------------------------------------
  const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

  function stepValue(value, mean, reversion, noiseScale) {
    const noise = (Math.random() - 0.5) * 2 * noiseScale;
    return value + (mean - value) * reversion + noise;
  }

  function fitCanvasToDisplaySize(canvas) {
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
  }

  // ---- Simulation -----------------------------------------------------------
  function stepSimulation() {
    const speedFactor = state.speed / 2;
    const bodyMean = state.heatTestActive ? HEAT_TEST_BODY_MEAN : BASE_BODY_MEAN;
    const ambientMean = state.heatTestActive ? HEAT_TEST_AMBIENT_MEAN : BASE_AMBIENT_MEAN;

    state.bodyTemp = clamp(
      stepValue(state.bodyTemp, bodyMean, 0.06, 0.022 * speedFactor),
      BODY_MIN, BODY_MAX
    );
    state.ambientTemp = clamp(
      stepValue(state.ambientTemp, ambientMean, 0.04, 0.05 * speedFactor),
      AMBIENT_MIN, AMBIENT_MAX
    );
  }

  // ---- Gauge rendering --------------------------------------------------------
  function drawGauge(canvas, value, min, max, threshold) {
    fitCanvasToDisplaySize(canvas);
    const ctx = canvas.getContext('2d');
    const w = canvas.width, h = canvas.height;
    const cx = w / 2, cy = h / 2;
    const r = Math.min(w, h) / 2 - Math.round(w * 0.02);

    const startAngle = Math.PI * 0.75;   // 135°
    const endAngle = Math.PI * 2.25;     // 405° -> 270° sweep
    const span = endAngle - startAngle;

    const angleFor = (v) => {
      const f = clamp((v - min) / (max - min), 0, 1);
      return startAngle + f * span;
    };

    ctx.clearRect(0, 0, w, h);

    // Bezel
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = '#14171a';
    ctx.fill();

    // Dial face
    const faceR = r - r * 0.05;
    ctx.beginPath();
    ctx.arc(cx, cy, faceR, 0, Math.PI * 2);
    ctx.fillStyle = '#f1e8d4';
    ctx.fill();

    const trackR = faceR - faceR * 0.16;
    const lineW = Math.max(4, faceR * 0.07);

    // Background track
    ctx.beginPath();
    ctx.arc(cx, cy, trackR, startAngle, endAngle);
    ctx.lineWidth = lineW;
    ctx.strokeStyle = 'rgba(35,32,26,0.16)';
    ctx.stroke();

    // Value arc
    const isHot = value > threshold;
    ctx.beginPath();
    ctx.arc(cx, cy, trackR, startAngle, angleFor(value));
    ctx.lineWidth = lineW;
    ctx.lineCap = 'round';
    ctx.strokeStyle = isHot ? '#c1432f' : '#3f8f7a';
    ctx.stroke();

    // Minor ticks
    const tickCount = 12;
    for (let i = 0; i <= tickCount; i++) {
      const v = min + (max - min) * (i / tickCount);
      const a = angleFor(v);
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(a);
      ctx.beginPath();
      ctx.moveTo(trackR - lineW * 0.55, 0);
      ctx.lineTo(trackR - lineW * 1.15, 0);
      ctx.lineWidth = Math.max(1.5, faceR * 0.012);
      ctx.strokeStyle = '#6b6354';
      ctx.stroke();
      ctx.restore();
    }

    // Threshold marker
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(angleFor(threshold));
    ctx.beginPath();
    ctx.moveTo(trackR - lineW * 1.6, 0);
    ctx.lineTo(trackR + lineW * 0.5, 0);
    ctx.lineWidth = Math.max(2, faceR * 0.018);
    ctx.strokeStyle = '#c1432f';
    ctx.stroke();
    ctx.restore();

    // Needle
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(angleFor(value));
    ctx.beginPath();
    ctx.moveTo(-faceR * 0.18, 0);
    ctx.lineTo(trackR - lineW * 1.4, 0);
    ctx.lineWidth = Math.max(3, faceR * 0.028);
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#23201a';
    ctx.stroke();
    ctx.restore();

    // Hub
    ctx.beginPath();
    ctx.arc(cx, cy, Math.max(4, faceR * 0.05), 0, Math.PI * 2);
    ctx.fillStyle = '#23201a';
    ctx.fill();
  }

  // ---- Strip chart rendering ---------------------------------------------------
  function drawStripChart() {
    const canvas = el.stripChart;
    fitCanvasToDisplaySize(canvas);
    const ctx = canvas.getContext('2d');
    const w = canvas.width, h = canvas.height;

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#181b1d';
    ctx.fillRect(0, 0, w, h);

    const yFor = (v) => {
      const f = clamp((v - CHART_MIN) / (CHART_MAX - CHART_MIN), 0, 1);
      return h - f * h;
    };

    // Faint horizontal grid
    ctx.strokeStyle = 'rgba(255,255,255,0.05)';
    ctx.lineWidth = 1;
    for (let v = 10; v <= 40; v += 10) {
      const y = Math.round(yFor(v)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    function dashedLine(value, color) {
      ctx.save();
      ctx.setLineDash([6, 5]);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = color;
      const y = Math.round(yFor(value)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
      ctx.restore();
    }

    // Threshold lines — distinct per channel
    dashedLine(AMBIENT_THRESHOLD, '#e2793f');
    dashedLine(BODY_THRESHOLD, '#c1432f');

    function plot(history, color) {
      ctx.beginPath();
      ctx.lineWidth = 2;
      ctx.strokeStyle = color;
      ctx.lineJoin = 'round';
      history.forEach((v, i) => {
        const x = (i / (HISTORY_LEN - 1)) * w;
        const y = yFor(v);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();
    }

    plot(ambientHistory, '#3f8f7a');
    plot(bodyHistory, '#d9a441');
  }

  // ---- Status / alert UI -------------------------------------------------------
  function updateStatusPill(pillEl, isAlert) {
    pillEl.dataset.state = isAlert ? 'alert' : 'normal';
    pillEl.querySelector('.status-text').textContent = isAlert ? 'Above threshold' : 'Normal';
  }

  function updateBanner() {
    const anyAlert = state.bodyAlert || state.ambientAlert;
    if (anyAlert && !state.acknowledged) {
      const parts = [];
      if (state.bodyAlert) parts.push(`body ${state.bodyTemp.toFixed(1)}°C (fever alarm)`);
      if (state.ambientAlert) parts.push(`ambient ${state.ambientTemp.toFixed(1)}°C (siren)`);
      el.alertText.textContent = `Danger alert — ${parts.join(' & ')}`;
      el.alertBanner.hidden = false;
    } else {
      el.alertBanner.hidden = true;
    }
    if (!anyAlert) state.acknowledged = false;
  }

  function checkThreshold() {
    const newBodyAlert = state.bodyTemp > BODY_THRESHOLD;
    const newAmbientAlert = state.ambientTemp > AMBIENT_THRESHOLD;

    if (newBodyAlert !== state.bodyAlert) {
      state.bodyAlert = newBodyAlert;
      logEvent(
        state.bodyAlert ? 'alert' : 'clear',
        `Body: ${state.bodyAlert ? 'crossed above' : 'returned below'} 37.0°C (now ${state.bodyTemp.toFixed(1)}°C)`
      );
      state.acknowledged = false;
    }

    if (newAmbientAlert !== state.ambientAlert) {
      state.ambientAlert = newAmbientAlert;
      logEvent(
        state.ambientAlert ? 'alert' : 'clear',
        `Ambient: ${state.ambientAlert ? 'crossed above' : 'returned below'} 25.0°C room baseline (now ${state.ambientTemp.toFixed(1)}°C)`
      );
      state.acknowledged = false;
    }

    updateStatusPill(el.bodyStatus, state.bodyAlert);
    updateStatusPill(el.ambientStatus, state.ambientAlert);
    updateBanner();
    manageAlarms();
  }

  // ---- Event log ----------------------------------------------------------------
  const MAX_LOG_ENTRIES = 50;

  function removeEmptyState() {
    const empty = el.eventList.querySelector('.empty-state');
    if (empty) empty.remove();
  }

  function addEmptyStateIfNeeded() {
    if (el.eventList.children.length === 0) {
      const li = document.createElement('li');
      li.className = 'empty-state';
      li.textContent = 'No events yet — entries appear here when a channel crosses its alert threshold.';
      el.eventList.appendChild(li);
    }
  }

  function logEvent(kind, message) {
    removeEmptyState();
    const li = document.createElement('li');
    li.dataset.kind = kind;
    const time = new Date().toLocaleTimeString([], { hour12: false });
    li.textContent = `[${time}] ${message}`;
    el.eventList.prepend(li);
    while (el.eventList.children.length > MAX_LOG_ENTRIES) {
      el.eventList.removeChild(el.eventList.lastChild);
    }
  }

  // ---- Audio: alarms --------------------------------------------------------------
  function unlockAudio() {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume();
    } catch (e) { /* Web Audio unavailable — fail silently */ }
  }

  // Body channel: urgent double-beep pulse, repeated while above threshold.
  function bodyBeepPulse() {
    if (!audioCtx) return;
    try {
      const now = audioCtx.currentTime;
      [0, 0.23].forEach((offset) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = 'square';
        osc.frequency.value = 1000;
        gain.gain.value = 0.0001;
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        const t = now + offset;
        gain.gain.exponentialRampToValueAtTime(0.15, t + 0.01);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
        osc.start(t);
        osc.stop(t + 0.2);
      });
    } catch (e) { /* ignore */ }
  }

  function startBodyAlarm() {
    if (state.bodyAlarmActive || !audioCtx) return;
    state.bodyAlarmActive = true;
    bodyBeepPulse();
    bodyAlarmInterval = setInterval(bodyBeepPulse, BODY_ALARM_INTERVAL_MS);
  }

  function stopBodyAlarm() {
    state.bodyAlarmActive = false;
    if (bodyAlarmInterval) clearInterval(bodyAlarmInterval);
    bodyAlarmInterval = null;
  }

  // Ambient channel: continuous rising/falling siren sweep while above threshold.
  function startSiren() {
    if (state.sirenActive || !audioCtx) return;
    state.sirenActive = true;

    sirenOsc = audioCtx.createOscillator();
    sirenGain = audioCtx.createGain();
    sirenOsc.type = 'sawtooth';
    sirenOsc.frequency.value = 500;
    sirenGain.gain.value = 0.0001;
    sirenOsc.connect(sirenGain);
    sirenGain.connect(audioCtx.destination);
    sirenOsc.start();

    const now = audioCtx.currentTime;
    sirenGain.gain.exponentialRampToValueAtTime(0.13, now + 0.05);

    let goingUp = true;
    const sweep = () => {
      if (!sirenOsc) return;
      const t = audioCtx.currentTime;
      const target = goingUp ? 900 : 450;
      sirenOsc.frequency.cancelScheduledValues(t);
      sirenOsc.frequency.setValueAtTime(sirenOsc.frequency.value, t);
      sirenOsc.frequency.linearRampToValueAtTime(target, t + SIREN_SWEEP_MS / 1000);
      goingUp = !goingUp;
    };
    sweep();
    sirenInterval = setInterval(sweep, SIREN_SWEEP_MS);
  }

  function stopSiren() {
    state.sirenActive = false;
    if (sirenInterval) clearInterval(sirenInterval);
    sirenInterval = null;
    if (sirenGain && audioCtx) {
      const now = audioCtx.currentTime;
      try {
        sirenGain.gain.cancelScheduledValues(now);
        sirenGain.gain.setValueAtTime(sirenGain.gain.value, now);
        sirenGain.gain.linearRampToValueAtTime(0.0001, now + 0.15);
      } catch (e) { /* ignore */ }
    }
    if (sirenOsc) {
      try { sirenOsc.stop(audioCtx.currentTime + 0.2); } catch (e) { /* ignore */ }
    }
    sirenOsc = null;
    sirenGain = null;
  }

  // Ensures running sound state always matches current alert/paused state.
  function manageAlarms() {
    if (state.paused) {
      stopBodyAlarm();
      stopSiren();
      return;
    }
    if (state.bodyAlert) startBodyAlarm(); else stopBodyAlarm();
    if (state.ambientAlert) startSiren(); else stopSiren();
  }

  // ---- Render / tick --------------------------------------------------------------
  function render() {
    el.bodyValue.textContent = state.bodyTemp.toFixed(1);
    el.ambientValue.textContent = state.ambientTemp.toFixed(1);
    drawGauge(el.bodyGauge, state.bodyTemp, BODY_MIN, BODY_MAX, BODY_THRESHOLD);
    drawGauge(el.ambientGauge, state.ambientTemp, AMBIENT_MIN, AMBIENT_MAX, AMBIENT_THRESHOLD);
    drawStripChart();
  }

  function tick() {
    if (state.mode === 'sim') stepSimulation();
    bodyHistory.push(state.bodyTemp);
    bodyHistory.shift();
    ambientHistory.push(state.ambientTemp);
    ambientHistory.shift();
    render();
    checkThreshold();
  }

  function startTicking() {
    if (tickHandle) clearInterval(tickHandle);
    tickHandle = setInterval(() => {
      if (!state.paused) tick();
    }, TICK_MS);
  }

  // ---- Mode switching ---------------------------------------------------------------
  function setMode(mode) {
    state.mode = mode;
    el.modeSimBtn.classList.toggle('is-active', mode === 'sim');
    el.modeSimBtn.setAttribute('aria-pressed', String(mode === 'sim'));
    el.modeManualBtn.classList.toggle('is-active', mode === 'manual');
    el.modeManualBtn.setAttribute('aria-pressed', String(mode === 'manual'));
    el.manualControls.hidden = mode !== 'manual';
    el.speedRange.disabled = mode === 'manual';
    el.speedGroup.style.opacity = mode === 'manual' ? '0.45' : '1';

    if (mode === 'manual') {
      el.bodySlider.value = state.bodyTemp.toFixed(1);
      el.bodyNumber.value = state.bodyTemp.toFixed(1);
      el.ambientSlider.value = state.ambientTemp.toFixed(1);
      el.ambientNumber.value = state.ambientTemp.toFixed(1);
    }
  }

  // ---- Manual input wiring --------------------------------------------------------
  function wireManualPair(slider, number, onChange) {
    function apply(rawValue) {
      const min = parseFloat(slider.min);
      const max = parseFloat(slider.max);
      let v = parseFloat(rawValue);
      if (Number.isNaN(v)) v = min;
      v = clamp(v, min, max);
      slider.value = v;
      number.value = v;
      onChange(v);
      render();
      checkThreshold();
    }
    slider.addEventListener('input', () => apply(slider.value));
    number.addEventListener('input', () => apply(number.value));
  }

  // ---- Reset ------------------------------------------------------------------------
  function resetAll() {
    state.bodyTemp = BASE_BODY_MEAN;
    state.ambientTemp = BASE_AMBIENT_MEAN;
    state.bodyAlert = false;
    state.ambientAlert = false;
    state.acknowledged = false;
    state.heatTestActive = false;
    state.paused = false;
    clearTimeout(heatTestTimer);
    stopBodyAlarm();
    stopSiren();

    bodyHistory.fill(state.bodyTemp);
    ambientHistory.fill(state.ambientTemp);

    el.pauseBtn.textContent = 'Pause';
    el.bodySlider.value = state.bodyTemp.toFixed(1);
    el.bodyNumber.value = state.bodyTemp.toFixed(1);
    el.ambientSlider.value = state.ambientTemp.toFixed(1);
    el.ambientNumber.value = state.ambientTemp.toFixed(1);

    el.eventList.innerHTML = '';
    addEmptyStateIfNeeded();
    updateStatusPill(el.bodyStatus, false);
    updateStatusPill(el.ambientStatus, false);
    el.alertBanner.hidden = true;

    render();
    logEvent('info', 'System reset to baseline');
  }

  // ---- Init ---------------------------------------------------------------------------
  function cacheRefs() {
    el = {
      modeSimBtn: document.getElementById('modeSimBtn'),
      modeManualBtn: document.getElementById('modeManualBtn'),
      manualControls: document.getElementById('manualControls'),

      alertBanner: document.getElementById('alertBanner'),
      alertText: document.getElementById('alertText'),
      alertDismiss: document.getElementById('alertDismiss'),

      bodyGauge: document.getElementById('bodyGauge'),
      ambientGauge: document.getElementById('ambientGauge'),
      bodyValue: document.getElementById('bodyValue'),
      ambientValue: document.getElementById('ambientValue'),
      bodyStatus: document.getElementById('bodyStatus'),
      ambientStatus: document.getElementById('ambientStatus'),

      bodySlider: document.getElementById('bodySlider'),
      bodyNumber: document.getElementById('bodyNumber'),
      ambientSlider: document.getElementById('ambientSlider'),
      ambientNumber: document.getElementById('ambientNumber'),

      stripChart: document.getElementById('stripChart'),

      speedGroup: document.getElementById('speedGroup'),
      speedRange: document.getElementById('speedRange'),
      speedReadout: document.getElementById('speedReadout'),
      pauseBtn: document.getElementById('pauseBtn'),
      heatTestBtn: document.getElementById('heatTestBtn'),
      resetBtn: document.getElementById('resetBtn'),

      eventList: document.getElementById('eventList'),
    };
  }

  function wireEvents() {
    el.modeSimBtn.addEventListener('click', () => setMode('sim'));
    el.modeManualBtn.addEventListener('click', () => setMode('manual'));

    el.alertDismiss.addEventListener('click', () => {
      state.acknowledged = true/* =========================================================================
   THERMA·WATCH
   Dual-channel temperature monitor — simulation + manual entry.

   Alert behaviour:
   - Ambient channel: alarm (siren) fires automatically once ambient
     temperature rises above normal room temperature (25.0°C).
   - Body channel: alarm (urgent beeping) fires automatically once body
     temperature rises above 37.0°C (low-grade fever threshold).
   Both alarms are continuous while the condition holds, and stop
   automatically once the reading drops back to normal or monitoring
   is paused.

   IMPORTANT — read before wiring to real hardware:
   Browsers do not expose a standard API for body or ambient temperature
   sensors. This file drives the UI from either (a) a bounded random-walk
   simulator, or (b) manual slider/number input. To use a real sensor,
   replace the `stepSimulation()` calls with values read from your hardware
   bridge (e.g. Web Bluetooth GATT Health Thermometer service, a Web
   Serial connection to a microcontroller, or a polling fetch to a local
   sensor API) and assign them to `state.bodyTemp` / `state.ambientTemp`
   before calling `render()` and `checkThreshold()`.
   ========================================================================= */

(function () {
  'use strict';

  // ---- Constants ---------------------------------------------------------
  const BODY_THRESHOLD    = 37.0;   // °C — low-grade fever alert
  const AMBIENT_THRESHOLD = 25.0;   // °C — above normal room temperature

  const TICK_MS      = 500;          // simulation / render tick
  const HISTORY_SECS = 60;
  const HISTORY_LEN  = Math.round((HISTORY_SECS * 1000) / TICK_MS);

  const BODY_MIN = 30, BODY_MAX = 42;
  const AMBIENT_MIN = 0, AMBIENT_MAX = 50;
  const CHART_MIN = 5, CHART_MAX = 45;

  const BASE_BODY_MEAN = 36.6;        // typical resting body temperature
  const BASE_AMBIENT_MEAN = 22.0;     // typical comfortable room temperature
  const HEAT_TEST_BODY_MEAN = 39.0;
  const HEAT_TEST_AMBIENT_MEAN = 33.0;
  const HEAT_TEST_DURATION_MS = 14000;

  const BODY_ALARM_INTERVAL_MS = 900;
  const SIREN_SWEEP_MS = 600;

  // ---- State --------------------------------------------------------------
  const state = {
    mode: 'sim',            // 'sim' | 'manual'
    paused: false,
    speed: 2,                // 1..5
    bodyTemp: BASE_BODY_MEAN,
    ambientTemp: BASE_AMBIENT_MEAN,
    bodyAlert: false,
    ambientAlert: false,
    acknowledged: false,
    heatTestActive: false,
    bodyAlarmActive: false,
    sirenActive: false,
  };

  const bodyHistory = new Array(HISTORY_LEN).fill(state.bodyTemp);
  const ambientHistory = new Array(HISTORY_LEN).fill(state.ambientTemp);

  let tickHandle = null;
  let heatTestTimer = null;

  // Audio nodes
  let audioCtx = null;
  let bodyAlarmInterval = null;
  let sirenOsc = null;
  let sirenGain = null;
  let sirenInterval = null;

  // ---- DOM refs (populated on init) ---------------------------------------
  let el = {};

  // ---- Utilities ------------------------------------------------------------
  const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

  function stepValue(value, mean, reversion, noiseScale) {
    const noise = (Math.random() - 0.5) * 2 * noiseScale;
    return value + (mean - value) * reversion + noise;
  }

  function fitCanvasToDisplaySize(canvas) {
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
  }

  // ---- Simulation -----------------------------------------------------------
  function stepSimulation() {
    const speedFactor = state.speed / 2;
    const bodyMean = state.heatTestActive ? HEAT_TEST_BODY_MEAN : BASE_BODY_MEAN;
    const ambientMean = state.heatTestActive ? HEAT_TEST_AMBIENT_MEAN : BASE_AMBIENT_MEAN;

    state.bodyTemp = clamp(
      stepValue(state.bodyTemp, bodyMean, 0.06, 0.022 * speedFactor),
      BODY_MIN, BODY_MAX
    );
    state.ambientTemp = clamp(
      stepValue(state.ambientTemp, ambientMean, 0.04, 0.05 * speedFactor),
      AMBIENT_MIN, AMBIENT_MAX
    );
  }

  // ---- Gauge rendering --------------------------------------------------------
  function drawGauge(canvas, value, min, max, threshold) {
    fitCanvasToDisplaySize(canvas);
    const ctx = canvas.getContext('2d');
    const w = canvas.width, h = canvas.height;
    const cx = w / 2, cy = h / 2;
    const r = Math.min(w, h) / 2 - Math.round(w * 0.02);

    const startAngle = Math.PI * 0.75;   // 135°
    const endAngle = Math.PI * 2.25;     // 405° -> 270° sweep
    const span = endAngle - startAngle;

    const angleFor = (v) => {
      const f = clamp((v - min) / (max - min), 0, 1);
      return startAngle + f * span;
    };

    ctx.clearRect(0, 0, w, h);

    // Bezel
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = '#14171a';
    ctx.fill();

    // Dial face
    const faceR = r - r * 0.05;
    ctx.beginPath();
    ctx.arc(cx, cy, faceR, 0, Math.PI * 2);
    ctx.fillStyle = '#f1e8d4';
    ctx.fill();

    const trackR = faceR - faceR * 0.16;
    const lineW = Math.max(4, faceR * 0.07);

    // Background track
    ctx.beginPath();
    ctx.arc(cx, cy, trackR, startAngle, endAngle);
    ctx.lineWidth = lineW;
    ctx.strokeStyle = 'rgba(35,32,26,0.16)';
    ctx.stroke();

    // Value arc
    const isHot = value > threshold;
    ctx.beginPath();
    ctx.arc(cx, cy, trackR, startAngle, angleFor(value));
    ctx.lineWidth = lineW;
    ctx.lineCap = 'round';
    ctx.strokeStyle = isHot ? '#c1432f' : '#3f8f7a';
    ctx.stroke();

    // Minor ticks
    const tickCount = 12;
    for (let i = 0; i <= tickCount; i++) {
      const v = min + (max - min) * (i / tickCount);
      const a = angleFor(v);
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(a);
      ctx.beginPath();
      ctx.moveTo(trackR - lineW * 0.55, 0);
      ctx.lineTo(trackR - lineW * 1.15, 0);
      ctx.lineWidth = Math.max(1.5, faceR * 0.012);
      ctx.strokeStyle = '#6b6354';
      ctx.stroke();
      ctx.restore();
    }

    // Threshold marker
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(angleFor(threshold));
    ctx.beginPath();
    ctx.moveTo(trackR - lineW * 1.6, 0);
    ctx.lineTo(trackR + lineW * 0.5, 0);
    ctx.lineWidth = Math.max(2, faceR * 0.018);
    ctx.strokeStyle = '#c1432f';
    ctx.stroke();
    ctx.restore();

    // Needle
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(angleFor(value));
    ctx.beginPath();
    ctx.moveTo(-faceR * 0.18, 0);
    ctx.lineTo(trackR - lineW * 1.4, 0);
    ctx.lineWidth = Math.max(3, faceR * 0.028);
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#23201a';
    ctx.stroke();
    ctx.restore();

    // Hub
    ctx.beginPath();
    ctx.arc(cx, cy, Math.max(4, faceR * 0.05), 0, Math.PI * 2);
    ctx.fillStyle = '#23201a';
    ctx.fill();
  }

  // ---- Strip chart rendering ---------------------------------------------------
  function drawStripChart() {
    const canvas = el.stripChart;
    fitCanvasToDisplaySize(canvas);
    const ctx = canvas.getContext('2d');
    const w = canvas.width, h = canvas.height;

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#181b1d';
    ctx.fillRect(0, 0, w, h);

    const yFor = (v) => {
      const f = clamp((v - CHART_MIN) / (CHART_MAX - CHART_MIN), 0, 1);
      return h - f * h;
    };

    // Faint horizontal grid
    ctx.strokeStyle = 'rgba(255,255,255,0.05)';
    ctx.lineWidth = 1;
    for (let v = 10; v <= 40; v += 10) {
      const y = Math.round(yFor(v)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    function dashedLine(value, color) {
      ctx.save();
      ctx.setLineDash([6, 5]);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = color;
      const y = Math.round(yFor(value)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
      ctx.restore();
    }

    // Threshold lines — distinct per channel
    dashedLine(AMBIENT_THRESHOLD, '#e2793f');
    dashedLine(BODY_THRESHOLD, '#c1432f');

    function plot(history, color) {
      ctx.beginPath();
      ctx.lineWidth = 2;
      ctx.strokeStyle = color;
      ctx.lineJoin = 'round';
      history.forEach((v, i) => {
        const x = (i / (HISTORY_LEN - 1)) * w;
        const y = yFor(v);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();
    }

    plot(ambientHistory, '#3f8f7a');
    plot(bodyHistory, '#d9a441');
  }

  // ---- Status / alert UI -------------------------------------------------------
  function updateStatusPill(pillEl, isAlert) {
    pillEl.dataset.state = isAlert ? 'alert' : 'normal';
    pillEl.querySelector('.status-text').textContent = isAlert ? 'Above threshold' : 'Normal';
  }

  function updateBanner() {
    const anyAlert = state.bodyAlert || state.ambientAlert;
    if (anyAlert && !state.acknowledged) {
      const parts = [];
      if (state.bodyAlert) parts.push(`body ${state.bodyTemp.toFixed(1)}°C (fever alarm)`);
      if (state.ambientAlert) parts.push(`ambient ${state.ambientTemp.toFixed(1)}°C (siren)`);
      el.alertText.textContent = `Danger alert — ${parts.join(' & ')}`;
      el.alertBanner.hidden = false;
    } else {
      el.alertBanner.hidden = true;
    }
    if (!anyAlert) state.acknowledged = false;
  }

  function checkThreshold() {
    const newBodyAlert = state.bodyTemp > BODY_THRESHOLD;
    const newAmbientAlert = state.ambientTemp > AMBIENT_THRESHOLD;

    if (newBodyAlert !== state.bodyAlert) {
      state.bodyAlert = newBodyAlert;
      logEvent(
        state.bodyAlert ? 'alert' : 'clear',
        `Body: ${state.bodyAlert ? 'crossed above' : 'returned below'} 37.0°C (now ${state.bodyTemp.toFixed(1)}°C)`
      );
      state.acknowledged = false;
    }

    if (newAmbientAlert !== state.ambientAlert) {
      state.ambientAlert = newAmbientAlert;
      logEvent(
        state.ambientAlert ? 'alert' : 'clear',
        `Ambient: ${state.ambientAlert ? 'crossed above' : 'returned below'} 25.0°C room baseline (now ${state.ambientTemp.toFixed(1)}°C)`
      );
      state.acknowledged = false;
    }

    updateStatusPill(el.bodyStatus, state.bodyAlert);
    updateStatusPill(el.ambientStatus, state.ambientAlert);
    updateBanner();
    manageAlarms();
  }

  // ---- Event log ----------------------------------------------------------------
  const MAX_LOG_ENTRIES = 50;

  function removeEmptyState() {
    const empty = el.eventList.querySelector('.empty-state');
    if (empty) empty.remove();
  }

  function addEmptyStateIfNeeded() {
    if (el.eventList.children.length === 0) {
      const li = document.createElement('li');
      li.className = 'empty-state';
      li.textContent = 'No events yet — entries appear here when a channel crosses its alert threshold.';
      el.eventList.appendChild(li);
    }
  }

  function logEvent(kind, message) {
    removeEmptyState();
    const li = document.createElement('li');
    li.dataset.kind = kind;
    const time = new Date().toLocaleTimeString([], { hour12: false });
    li.textContent = `[${time}] ${message}`;
    el.eventList.prepend(li);
    while (el.eventList.children.length > MAX_LOG_ENTRIES) {
      el.eventList.removeChild(el.eventList.lastChild);
    }
  }

  // ---- Audio: alarms --------------------------------------------------------------
  function unlockAudio() {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume();
    } catch (e) { /* Web Audio unavailable — fail silently */ }
  }

  // Body channel: urgent double-beep pulse, repeated while above threshold.
  function bodyBeepPulse() {
    if (!audioCtx) return;
    try {
      const now = audioCtx.currentTime;
      [0, 0.23].forEach((offset) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = 'square';
        osc.frequency.value = 1000;
        gain.gain.value = 0.0001;
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        const t = now + offset;
        gain.gain.exponentialRampToValueAtTime(0.15, t + 0.01);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
        osc.start(t);
        osc.stop(t + 0.2);
      });
    } catch (e) { /* ignore */ }
  }

  function startBodyAlarm() {
    if (state.bodyAlarmActive || !audioCtx) return;
    state.bodyAlarmActive = true;
    bodyBeepPulse();
    bodyAlarmInterval = setInterval(bodyBeepPulse, BODY_ALARM_INTERVAL_MS);
  }

  function stopBodyAlarm() {
    state.bodyAlarmActive = false;
    if (bodyAlarmInterval) clearInterval(bodyAlarmInterval);
    bodyAlarmInterval = null;
  }

  // Ambient channel: continuous rising/falling siren sweep while above threshold.
  function startSiren() {
    if (state.sirenActive || !audioCtx) return;
    state.sirenActive = true;

    sirenOsc = audioCtx.createOscillator();
    sirenGain = audioCtx.createGain();
    sirenOsc.type = 'sawtooth';
    sirenOsc.frequency.value = 500;
    sirenGain.gain.value = 0.0001;
    sirenOsc.connect(sirenGain);
    sirenGain.connect(audioCtx.destination);
    sirenOsc.start();

    const now = audioCtx.currentTime;
    sirenGain.gain.exponentialRampToValueAtTime(0.13, now + 0.05);

    let goingUp = true;
    const sweep = () => {
      if (!sirenOsc) return;
      const t = audioCtx.currentTime;
      const target = goingUp ? 900 : 450;
      sirenOsc.frequency.cancelScheduledValues(t);
      sirenOsc.frequency.setValueAtTime(sirenOsc.frequency.value, t);
      sirenOsc.frequency.linearRampToValueAtTime(target, t + SIREN_SWEEP_MS / 1000);
      goingUp = !goingUp;
    };
    sweep();
    sirenInterval = setInterval(sweep, SIREN_SWEEP_MS);
  }

  function stopSiren() {
    state.sirenActive = false;
    if (sirenInterval) clearInterval(sirenInterval);
    sirenInterval = null;
    if (sirenGain && audioCtx) {
      const now = audioCtx.currentTime;
      try {
        sirenGain.gain.cancelScheduledValues(now);
        sirenGain.gain.setValueAtTime(sirenGain.gain.value, now);
        sirenGain.gain.linearRampToValueAtTime(0.0001, now + 0.15);
      } catch (e) { /* ignore */ }
    }
    if (sirenOsc) {
      try { sirenOsc.stop(audioCtx.currentTime + 0.2); } catch (e) { /* ignore */ }
    }
    sirenOsc = null;
    sirenGain = null;
  }

  // Ensures running sound state always matches current alert/paused state.
  function manageAlarms() {
    if (state.paused) {
      stopBodyAlarm();
      stopSiren();
      return;
    }
    if (state.bodyAlert) startBodyAlarm(); else stopBodyAlarm();
    if (state.ambientAlert) startSiren(); else stopSiren();
  }

  // ---- Render / tick --------------------------------------------------------------
  function render() {
    el.bodyValue.textContent = state.bodyTemp.toFixed(1);
    el.ambientValue.textContent = state.ambientTemp.toFixed(1);
    drawGauge(el.bodyGauge, state.bodyTemp, BODY_MIN, BODY_MAX, BODY_THRESHOLD);
    drawGauge(el.ambientGauge, state.ambientTemp, AMBIENT_MIN, AMBIENT_MAX, AMBIENT_THRESHOLD);
    drawStripChart();
  }

  function tick() {
    if (state.mode === 'sim') stepSimulation();
    bodyHistory.push(state.bodyTemp);
    bodyHistory.shift();
    ambientHistory.push(state.ambientTemp);
    ambientHistory.shift();
    render();
    checkThreshold();
  }

  function startTicking() {
    if (tickHandle) clearInterval(tickHandle);
    tickHandle = setInterval(() => {
      if (!state.paused) tick();
    }, TICK_MS);
  }

  // ---- Mode switching ---------------------------------------------------------------
  function setMode(mode) {
    state.mode = mode;
    el.modeSimBtn.classList.toggle('is-active', mode === 'sim');
    el.modeSimBtn.setAttribute('aria-pressed', String(mode === 'sim'));
    el.modeManualBtn.classList.toggle('is-active', mode === 'manual');
    el.modeManualBtn.setAttribute('aria-pressed', String(mode === 'manual'));
    el.manualControls.hidden = mode !== 'manual';
    el.speedRange.disabled = mode === 'manual';
    el.speedGroup.style.opacity = mode === 'manual' ? '0.45' : '1';

    if (mode === 'manual') {
      el.bodySlider.value = state.bodyTemp.toFixed(1);
      el.bodyNumber.value = state.bodyTemp.toFixed(1);
      el.ambientSlider.value = state.ambientTemp.toFixed(1);
      el.ambientNumber.value = state.ambientTemp.toFixed(1);
    }
  }

  // ---- Manual input wiring --------------------------------------------------------
  function wireManualPair(slider, number, onChange) {
    function apply(rawValue) {
      const min = parseFloat(slider.min);
      const max = parseFloat(slider.max);
      let v = parseFloat(rawValue);
      if (Number.isNaN(v)) v = min;
      v = clamp(v, min, max);
      slider.value = v;
      number.value = v;
      onChange(v);
      render();
      checkThreshold();
    }
    slider.addEventListener('input', () => apply(slider.value));
    number.addEventListener('input', () => apply(number.value));
  }

  // ---- Reset ------------------------------------------------------------------------
  function resetAll() {
    state.bodyTemp = BASE_BODY_MEAN;
    state.ambientTemp = BASE_AMBIENT_MEAN;
    state.bodyAlert = false;
    state.ambientAlert = false;
    state.acknowledged = false;
    state.heatTestActive = false;
    state.paused = false;
    clearTimeout(heatTestTimer);
    stopBodyAlarm();
    stopSiren();

    bodyHistory.fill(state.bodyTemp);
    ambientHistory.fill(state.ambientTemp);

    el.pauseBtn.textContent = 'Pause';
    el.bodySlider.value = state.bodyTemp.toFixed(1);
    el.bodyNumber.value = state.bodyTemp.toFixed(1);
    el.ambientSlider.value = state.ambientTemp.toFixed(1);
    el.ambientNumber.value = state.ambientTemp.toFixed(1);

    el.eventList.innerHTML = '';
    addEmptyStateIfNeeded();
    updateStatusPill(el.bodyStatus, false);
    updateStatusPill(el.ambientStatus, false);
    el.alertBanner.hidden = true;

    render();
    logEvent('info', 'System reset to baseline');
  }

  // ---- Init ---------------------------------------------------------------------------
  function cacheRefs() {
    el = {
      modeSimBtn: document.getElementById('modeSimBtn'),
      modeManualBtn: document.getElementById('modeManualBtn'),
      manualControls: document.getElementById('manualControls'),

      alertBanner: document.getElementById('alertBanner'),
      alertText: document.getElementById('alertText'),
      alertDismiss: document.getElementById('alertDismiss'),

      bodyGauge: document.getElementById('bodyGauge'),
      ambientGauge: document.getElementById('ambientGauge'),
      bodyValue: document.getElementById('bodyValue'),
      ambientValue: document.getElementById('ambientValue'),
      bodyStatus: document.getElementById('bodyStatus'),
      ambientStatus: document.getElementById('ambientStatus'),

      bodySlider: document.getElementById('bodySlider'),
      bodyNumber: document.getElementById('bodyNumber'),
      ambientSlider: document.getElementById('ambientSlider'),
      ambientNumber: document.getElementById('ambientNumber'),

      stripChart: document.getElementById('stripChart'),

      speedGroup: document.getElementById('speedGroup'),
      speedRange: document.getElementById('speedRange'),
      speedReadout: document.getElementById('speedReadout'),
      pauseBtn: document.getElementById('pauseBtn'),
      heatTestBtn: document.getElementById('heatTestBtn'),
      resetBtn: document.getElementById('resetBtn'),

      eventList: document.getElementById('eventList'),
    };
  }

  function wireEvents() {
    el.modeSimBtn.addEventListener('click', () => setMode('sim'));
    el.modeManualBtn.addEventListener('click', () => setMode('manual'));

    el.alertDismiss.addEventListener('click', () => {
      state.acknowledged = true;
      el.alertBanner.hidden = true;
    });

    wireManualPair(el.bodySlider, el.bodyNumber, (v) => { state.bodyTemp = v; });
    wireManualPair(el.ambientSlider, el.ambientNumber, (v) => { state.ambientTemp = v; });

    el.speedRange.addEventListener('input', () => {
      state.speed = parseInt(el.speedRange.value, 10);
      el.speedReadout.textContent = String(state.speed);
    });

    el.pauseBtn.addEventListener('click', () => {
      state.paused = !state.paused;
      el.pauseBtn.textContent = state.paused ? 'Resume' : 'Pause';
      manageAlarms();
    });

    el.heatTestBtn.addEventListener('click', () => {
      if (state.mode !== 'sim') setMode('sim');
      state.heatTestActive = true;
      logEvent('info', 'Heat test triggered — drifting both channels upward for 14s');
      clearTimeout(heatTestTimer);
      heatTestTimer = setTimeout(() => {
        state.heatTestActive = false;
        logEvent('info', 'Heat test ended — channels reverting to baseline');
      }, HEAT_TEST_DURATION_MS);
    });

    el.resetBtn.addEventListener('click', resetAll);

    document.body.addEventListener('click', unlockAudio, { once: true });

    let resizeRaf = null;
    window.addEventListener('resize', () => {
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      resizeRaf = requestAnimationFrame(render);
    });
  }

  function init() {
    cacheRefs();
    wireEvents();
    addEmptyStateIfNeeded();
    render();
    startTicking();
  }

  document.addEventListener('DOMContentLoaded', init);
})();

      el.alertBanner.hidden = true;
    });

    wireManualPair(el.bodySlider, el.bodyNumber, (v) => { state.bodyTemp = v; });
    wireManualPair(el.ambientSlider, el.ambientNumber, (v) => { state.ambientTemp = v; });

    el.speedRange.addEventListener('input', () => {
      state.speed = parseInt(el.speedRange.value, 10);
      el.speedReadout.textContent = String(state.speed);
    });

    el.pauseBtn.addEventListener('click', () => {
      state.paused = !state.paused;
      el.pauseBtn.textContent = state.paused ? 'Resume' : 'Pause';
      manageAlarms();
    });

    el.heatTestBtn.addEventListener('click', () => {
      if (state.mode !== 'sim') setMode('sim');
      state.heatTestActive = true;
      logEvent('info', 'Heat test triggered — drifting both channels upward for 14s');
      clearTimeout(heatTestTimer);
      heatTestTimer = setTimeout(() => {
        state.heatTestActive = false;
        logEvent('info', 'Heat test ended — channels reverting to baseline');
      }, HEAT_TEST_DURATION_MS);
    });

    el.resetBtn.addEventListener('click', resetAll);

    document.body.addEventListener('click', unlockAudio, { once: true });

    let resizeRaf = null;
    window.addEventListener('resize', () => {
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      resizeRaf = requestAnimationFrame(render);
    });
  }

  function init() {
    cacheRefs();
    wireEvents();
    addEmptyStateIfNeeded();
    render();
    startTicking();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
