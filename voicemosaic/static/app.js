"use strict";
// Voice Mosaic: the page. Two tabs: record the sounds of a voice library, rebuild an uploaded sound with them.

const $ = (id) => document.getElementById(id);
const NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const midiName = (m) => NAMES[((Math.round(m) % 12) + 12) % 12] + (Math.floor(Math.round(m) / 12) - 1);
const midiFreq = (m) => 440 * 2 ** ((m - 69) / 12);
const freqMidi = (f) => 69 + 12 * Math.log2(f / 440);

async function api(path, opts) {
  const r = await fetch(path, opts);
  if (!r.ok) {
    let msg = r.statusText;
    try { msg = (await r.json()).detail || msg; } catch (e) { /* not JSON */ }
    throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
  }
  return r.json();
}
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
function form(obj) { const f = new FormData(); for (const [k, v] of Object.entries(obj)) f.append(k, v); return f; }

// ------------------------------------------------------------------ tabs
for (const b of document.querySelectorAll(".tab")) {
  b.onclick = () => {
    document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("on", x === b));
    $("tab-record").hidden = b.dataset.tab !== "record";
    $("tab-rebuild").hidden = b.dataset.tab !== "rebuild";
    if (b.dataset.tab === "rebuild") { stopRecording(); loadResults(); }
  };
}

// ------------------------------------------------------------------ libraries
let LIB = null;          // the open library: {id, name, sounds: [...]}
let SEL = null;          // id of the selected sound

async function loadLibs(open) {
  const libs = await api("/api/libraries");
  const count = (l) => (l.kind === "sounds" ? `${l.recorded} sounds` : `${l.recorded}/${l.total}`);
  open = open || $("lib").value;
  $("lib").innerHTML = libs.map((l) => `<option value="${l.id}">${esc(l.name)} (${count(l)})</option>`).join("");
  if (open && libs.some((l) => l.id === open)) $("lib").value = open;
  const ticked = new Set([...document.querySelectorAll("#rb-libs input:checked")].map((x) => x.value));
  $("rb-libs").innerHTML = libs.map((l, k) => `<label class="check"><input type="checkbox" value="${l.id}"
    ${ticked.size ? (ticked.has(l.id) ? "checked" : "") : k === 0 ? "checked" : ""}> ${esc(l.name)} (${count(l)})</label>`).join("");
  $("new").hidden = libs.length > 0;
  if (libs.length) await openLib($("lib").value);
}

async function openLib(id) {
  LIB = await api(`/api/libraries/${id}`);
  SEL = null;
  $("studio").hidden = LIB.kind === "sounds";
  $("files").hidden = LIB.kind !== "sounds";
  $("progress").textContent = "";
  if (LIB.kind === "sounds") return renderFiles();
  const groups = [...new Set(LIB.sounds.map((s) => s.group))];
  $("group").innerHTML = groups.map((g) => `<option>${esc(g)}</option>`).join("");
  const todo = LIB.sounds.find((s) => !s.recorded) || LIB.sounds[0];
  $("group").value = todo.group;
  select(todo.id);
}

const sound = () => (LIB && SEL !== null ? LIB.sounds[SEL] : null);

function select(i) {
  SEL = i;
  const s = sound();
  if ($("group").value !== s.group) $("group").value = s.group;
  $("progress").textContent = `${LIB.sounds.filter((x) => x.recorded).length} of ${LIB.sounds.length} sounds recorded`;
  $("chips").innerHTML = "";
  for (const x of LIB.sounds.filter((x) => x.group === s.group)) {
    const b = document.createElement("button");
    b.className = "chip" + (x.recorded ? (Math.abs(x.cents || 0) > 50 ? " warn" : " done") : "") + (x.id === i ? " sel" : "");
    b.textContent = x.note || x.sound;
    b.onclick = () => { stopRecording(); select(x.id); };
    $("chips").append(b);
  }
  $("ask").textContent = s.midi !== null ? `Sing “${s.say}” on ${s.note}` : `Make the sound “${s.say}”`;
  $("tone").disabled = s.midi === null;
  $("replay").disabled = $("delete").disabled = !s.recorded;
  $("held").style.width = "0";
}

function nextTodo() {
  const after = LIB.sounds.slice(SEL + 1).concat(LIB.sounds.slice(0, SEL + 1));
  return after.find((s) => !s.recorded) || null;
}

$("lib").onchange = () => { stopRecording(); openLib($("lib").value); };
$("group").onchange = () => {
  stopRecording();
  const inGroup = LIB.sounds.filter((s) => s.group === $("group").value);
  select((inGroup.find((s) => !s.recorded) || inGroup[0]).id);
};

// ---------- a library of sounds from files
function renderFiles() {
  const kept = LIB.sounds.filter((s) => s.recorded);
  $("progress").textContent = `${kept.length} sounds`;
  $("files-list").innerHTML = "";
  for (const s of kept) {
    const row = document.createElement("div");
    row.className = "row";
    row.innerHTML = `<span class="name">${esc(s.sound)}</span><span class="muted">${s.seconds} s</span>
      <button class="quiet">Play</button><button class="quiet danger">Delete</button>`;
    const [play, del] = row.querySelectorAll("button");
    play.onclick = () => new Audio(`/api/libraries/${LIB.id}/sounds/${s.id}/audio`).play();
    del.onclick = async () => {
      if (del.textContent !== "Really delete?") { del.textContent = "Really delete?"; return setTimeout(() => { del.textContent = "Delete"; }, 3000); }
      await api(`/api/libraries/${LIB.id}/sounds/${s.id}`, { method: "DELETE" });
      await loadLibs(LIB.id);
    };
    $("files-list").append(row);
  }
}
// Any number of files: sent 20 at a time, in name order, so a big folder shows its progress and never times out
const AUDIO = /\.(wav|mp3|m4a|aac|flac|ogg|oga|opus|aif|aiff|wma|webm|mp4)$/i;
async function addFiles(list) {
  const files = [...list].filter((f) => AUDIO.test(f.name) || f.type.startsWith("audio/"))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const say = (t) => { $("files-status").textContent = t; };
  if (!files.length) return say("No audio file there.");
  let added = 0;
  const refused = [];
  try {
    for (let k = 0; k < files.length; k += 20) {
      say(`Adding… ${k} of ${files.length}`);
      const body = new FormData();
      for (const f of files.slice(k, k + 20)) body.append("files", f);
      const r = await api(`/api/libraries/${LIB.id}/files`, { method: "POST", body });
      added += r.added; refused.push(...r.refused);
    }
    say(`${added} added.` + (refused.length ? ` Refused: ${refused.join("; ")}.` : ""));
  } catch (e) { say(`Stopped after ${added} files: ${e.message}`); }
  await loadLibs(LIB.id);
}
for (const id of ["files-input", "folder-input"]) $(id).onchange = async () => { await addFiles($(id).files); $(id).value = ""; };
$("files").ondragover = (e) => { e.preventDefault(); $("files").classList.add("over"); };
$("files").ondragleave = () => $("files").classList.remove("over");
$("files").ondrop = (e) => { e.preventDefault(); $("files").classList.remove("over"); addFiles(e.dataTransfer.files); };

// ---------- new library
for (const id of ["new-low", "new-high"]) {
  for (let m = 28; m <= 88; m++) $(id).add(new Option(midiName(m), m));
  $(id).onchange = newCount;
}
$("new-low").value = 45; $("new-high").value = 64;
async function newCount() {                              // the languages, and how many sounds this range asks for
  const voice = $("new-kind").value === "voice";
  $("new-notes").hidden = !voice;
  if (!voice) { $("new-count").textContent = ""; return; }
  const [low, high] = [$("new-low").value, $("new-high").value].map(Number).sort((a, b) => a - b);
  const langs = await api(`/api/languages?low=${low}&high=${high}`);
  const mine = $("new-lang").value || localStorage.getItem("lang") || (navigator.language || "en").slice(0, 2);
  $("new-lang").innerHTML = langs.map((l) => `<option value="${l.id}">${esc(l.name)}</option>`).join("");
  $("new-lang").value = langs.some((l) => l.id === mine) ? mine : "en";
  $("new-count").textContent = `${langs.find((l) => l.id === $("new-lang").value).sounds} sounds to record`;
}
$("new-kind").onchange = newCount;
$("new-lang").onchange = () => { localStorage.setItem("lang", $("new-lang").value); newCount(); };
newCount();
$("new-open").onclick = () => { $("new").hidden = !$("new").hidden; };
$("new").onsubmit = async (e) => {
  e.preventDefault();
  try {
    const l = await api("/api/libraries", { method: "POST", body: form({ name: $("new-name").value, kind: $("new-kind").value, lang: $("new-lang").value,
      low: Math.min($("new-low").value, $("new-high").value), high: Math.max($("new-low").value, $("new-high").value) }) });
    $("new").hidden = true;
    await loadLibs(l.id);
  } catch (err) { $("new-count").textContent = err.message; }
};

// "Find my range": the lowest note held, then the highest; each is kept once it has been held for 0.7 s
let MEASURE = null;        // {resolve, midi heard, since when}
const heldNote = () => new Promise((resolve) => { MEASURE = { resolve, midi: null, since: 0 }; });
$("range-go").onclick = async () => {
  const say = (t) => { $("range-status").textContent = t; };
  try { await ensureMic(); } catch (e) { return say(e.message); }
  $("range-go").disabled = true;
  say("Sing your lowest note and hold it…");
  const low = await heldNote();
  $("new-low").value = low;
  say(`Lowest: ${midiName(low)}. Take a breath…`);
  await new Promise((r) => setTimeout(r, 1500));
  say(`Lowest: ${midiName(low)}. Now sing your highest note and hold it…`);
  let high = await heldNote();
  while (high <= low + 4) { say(`That was ${midiName(high)}, too close to your lowest. Sing your highest note…`); high = await heldNote(); }
  $("new-high").value = high;
  say(`Your range: ${midiName(low)} to ${midiName(high)}. Correct it below if it looks wrong.`);
  $("range-go").disabled = false;
  newCount();
};

// ------------------------------------------------------------------ microphone: the last 30 s are kept in memory
const MIC = { ctx: null, sr: 48000, ring: null, n: 0, stream: null, source: null };
const TAP = `registerProcessor("tap", class extends AudioWorkletProcessor {
  process(inputs) { const c = inputs[0][0]; if (c) this.port.postMessage(c.slice(0)); return true; }
});`;

async function ensureMic() {
  if (MIC.ctx) { if (MIC.ctx.state !== "running") await MIC.ctx.resume(); return; }
  if (!navigator.mediaDevices) throw new Error("no microphone: open the page at http://localhost or over HTTPS");
  MIC.ctx = new AudioContext();
  MIC.sr = MIC.ctx.sampleRate;
  MIC.ring = new Float32Array(Math.round(MIC.sr * 30));
  await MIC.ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([TAP], { type: "application/javascript" })));
  MIC.node = new AudioWorkletNode(MIC.ctx, "tap");
  MIC.node.port.onmessage = (e) => {
    const b = e.data, r = MIC.ring, at = MIC.n % r.length;
    if (at + b.length <= r.length) r.set(b, at);
    else { r.set(b.subarray(0, r.length - at), at); r.set(b.subarray(r.length - at), 0); }
    MIC.n += b.length;
  };
  const silent = MIC.ctx.createGain();
  silent.gain.value = 0;
  MIC.node.connect(silent).connect(MIC.ctx.destination);      // keeps the tap running, plays nothing
  await plugMic();
  await fillMics();
  setInterval(tick, 60);
}

async function plugMic() {
  const id = localStorage.getItem("mic") || "";
  if (MIC.stream) MIC.stream.getTracks().forEach((t) => t.stop());
  if (MIC.source) MIC.source.disconnect();
  // the browser's "improvements" are off: they chew held notes and pump the volume
  const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 };
  if (id) audio.deviceId = { exact: id };
  try { MIC.stream = await navigator.mediaDevices.getUserMedia({ audio }); }
  catch (e) { delete audio.deviceId; MIC.stream = await navigator.mediaDevices.getUserMedia({ audio }); }
  MIC.source = MIC.ctx.createMediaStreamSource(MIC.stream);
  MIC.source.connect(MIC.node);
}

async function fillMics() {
  const mics = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput");
  $("mic").innerHTML = mics.map((d, k) => `<option value="${d.deviceId}">${esc(d.label || "Microphone " + (k + 1))}</option>`).join("");
  const live = MIC.stream.getAudioTracks()[0].getSettings().deviceId;
  if (live) $("mic").value = live;
}
$("mic").onchange = async () => { localStorage.setItem("mic", $("mic").value); if (MIC.ctx) await plugMic(); };

function cut(a, b) {       // samples a..b counted since the microphone started
  const r = MIC.ring, out = new Float32Array(b - a);
  for (let k = 0; k < out.length; k++) out[k] = r[(a + k) % r.length];
  return out;
}

function wav(x, sr) {      // 32-bit float WAV: exactly what the microphone gave
  const v = new DataView(new ArrayBuffer(44 + x.length * 4));
  const str = (o, s) => { for (let k = 0; k < s.length; k++) v.setUint8(o + k, s.charCodeAt(k)); };
  str(0, "RIFF"); v.setUint32(4, 36 + x.length * 4, true); str(8, "WAVEfmt "); v.setUint32(16, 16, true);
  v.setUint16(20, 3, true); v.setUint16(22, 1, true); v.setUint32(24, sr, true); v.setUint32(28, sr * 4, true);
  v.setUint16(32, 4, true); v.setUint16(34, 32, true); str(36, "data"); v.setUint32(40, x.length * 4, true);
  for (let k = 0; k < x.length; k++) v.setFloat32(44 + k * 4, x[k], true);
  return new Blob([v], { type: "audio/wav" });
}

// ---------- pitch (YIN) and level of what the microphone hears now
function yin(x, sr, fmin, fmax) {
  const tmin = Math.max(2, Math.floor(sr / fmax)), tmax = Math.min(x.length >> 1, Math.floor(sr / fmin) + 1);
  const w = x.length - tmax, d = new Float32Array(tmax + 1);
  for (let tau = 1; tau <= tmax; tau++) {
    let s = 0;
    for (let j = 0; j < w; j++) { const q = x[j] - x[j + tau]; s += q * q; }
    d[tau] = s;
  }
  let run = 0, best = -1;
  const c = new Float32Array(tmax + 1).fill(1);
  for (let tau = 1; tau <= tmax; tau++) { run += d[tau]; c[tau] = d[tau] * tau / Math.max(run, 1e-12); }
  for (let tau = tmin; tau < tmax; tau++) {
    if (c[tau] < 0.15) { best = tau; while (best + 1 < tmax && c[best + 1] < c[best]) best++; break; }
  }
  if (best < 0) {
    best = tmin;
    for (let tau = tmin; tau < tmax; tau++) if (c[tau] < c[best]) best = tau;
    if (c[best] > 0.35) return 0;
  }
  const den = c[best - 1] - 2 * c[best] + c[best + 1];
  return sr / (best + (Math.abs(den) > 1e-12 ? 0.5 * (c[best - 1] - c[best + 1]) / den : 0));
}

function hear(target) {    // target: expected frequency, 0 = any
  const raw = cut(Math.max(0, MIC.n - 4096), MIC.n), x = new Float32Array(raw.length >> 1);
  let e = 0;
  for (let k = 0; k < x.length; k++) { x[k] = (raw[2 * k] + raw[2 * k + 1]) / 2; e += x[k] * x[k]; }   // half rate: 4x cheaper
  const db = 10 * Math.log10(e / Math.max(1, x.length) + 1e-12);
  const f0 = db > -55 && x.length > 512 ? yin(x, MIC.sr / 2, target ? target / 2.2 : 60, target ? target * 2.2 : 1000) : 0;
  return { db, f0, cents: f0 && target ? 1200 * Math.log2(f0 / target) : 0 };
}

// ------------------------------------------------------------------ recording a sound
// idle -> wait (armed: listens for the right note) -> rec (the take runs) -> send -> next sound, armed again
const REC = { mode: "idle", onSince: null, start: 0, held: 0, quietSince: null, peak: -99, floor: -60, muteUntil: 0 };
const status = (t) => { $("status").textContent = t; };

function setMode(m) {
  REC.mode = m; REC.onSince = REC.quietSince = null; REC.held = 0; REC.peak = -99;
  $("arm").textContent = m === "idle" ? "Record" : "Stop";
  $("arm").classList.toggle("live", m === "rec" || m === "manual");
  $("manual").textContent = m === "manual" ? "End the take" : "By hand";
  $("manual").disabled = m === "wait" || m === "rec" || m === "send";
}
function stopRecording() { if (REC.mode !== "idle") { setMode("idle"); videoStop(); status(""); } }

$("arm").onclick = async () => {
  if (REC.mode !== "idle") return stopRecording();
  try { await ensureMic(); } catch (e) { return status(e.message); }
  REC.floor = Math.max(-70, hear(0).db);
  setMode("wait"); videoStart();
  status("Listening…");
};
$("manual").onclick = async () => {
  if (REC.mode === "manual") return send(REC.start, MIC.n);
  try { await ensureMic(); } catch (e) { return status(e.message); }
  setMode("manual"); videoStart();
  REC.start = MIC.n;
  status("Recording.");
};

function tick() {
  const s = sound(), now = MIC.n, sr = MIC.sr;
  const pitched = s && s.midi !== null;
  const h = hear(pitched && !MEASURE ? midiFreq(s.midi) : 0);
  drawGraph(h, pitched && !MEASURE);
  if (MEASURE) {
    const m = h.f0 ? Math.round(freqMidi(h.f0)) : null;
    if (m === null || m !== MEASURE.midi) { MEASURE.midi = m; MEASURE.since = now; }
    else if (now - MEASURE.since > 0.7 * sr && m >= 28 && m <= 88) { const done = MEASURE.resolve; MEASURE = null; done(m); }
    return;
  }
  if (!s || performance.now() < REC.muteUntil) return;
  if (REC.mode === "wait") {
    const on = pitched ? h.f0 > 0 && Math.abs(h.cents) <= 50 : h.db > Math.max(REC.floor + 18, -40);
    if (!on) { REC.onSince = null; REC.floor = Math.min(REC.floor + 0.02, Math.max(-70, h.db)); return; }
    REC.onSince = REC.onSince ?? now;
    if (!pitched || now - REC.onSince > 0.25 * sr) {
      const from = Math.max(0, REC.onSince - Math.round(0.4 * sr));      // keeps the attack and a little silence
      setMode("rec"); REC.start = from;
      status("Recording: hold the sound.");
    }
  } else if (REC.mode === "rec") {
    REC.peak = Math.max(REC.peak, h.db);
    const quiet = h.db < REC.peak - 25;
    if (pitched ? h.f0 > 0 && Math.abs(h.cents) <= 60 : !quiet) REC.held += 0.06;
    REC.quietSince = quiet ? REC.quietSince ?? now : null;
    $("held").style.width = `${Math.min(100, 100 * REC.held / (pitched ? 2.5 : 1))}%`;
    if (pitched && REC.held >= 2.5) status("Got it, you can stop.");
    const tooLong = now - REC.start > (pitched ? 8 : 3) * sr;
    if ((REC.quietSince !== null && now - REC.quietSince > 0.3 * sr) || tooLong) {
      if (pitched && REC.held < 1) { setMode("wait"); status("Too short: hold the note for about three seconds."); }
      else send(REC.start, now, true);
    }
  }
}

async function send(a, b, auto = false) {
  const s = sound(), body = new FormData();
  setMode("send"); status("Sending the take…");
  a = Math.max(a, MIC.n - MIC.ring.length + 1);
  body.append("audio", wav(cut(a, b), MIC.sr), "prise.wav");
  const video = await videoStop();
  if (video) { body.append("video", video, "prise"); body.append("video_offset", Math.max(0, (a - VID.startN) / MIC.sr)); }
  try {
    const r = await api(`/api/libraries/${LIB.id}/sounds/${s.id}`, { method: "POST", body });
    LIB.sounds[s.id] = r;
    const what = r.note ? `${r.note}${r.cents !== undefined ? `, ${r.cents > 0 ? "+" : ""}${r.cents} cents` : ""}` : `“${r.say}”`;
    const next = nextTodo();
    if (r.warning || !auto || !next) {                   // something to look at, or nothing left: stop here
      setMode("idle"); select(s.id);
      status(r.warning ? `Kept (${what}), but: ${r.warning}.` : next ? `Kept: ${what}.` : `Kept: ${what}. Everything is recorded.`);
    } else {
      select(next.id); setMode("wait"); videoStart();
      REC.muteUntil = performance.now() + 700;
      status(`Kept: ${what}. Next one.`);
    }
  } catch (e) { setMode("idle"); select(s.id); status(`Take refused: ${e.message}.`); }
}

$("replay").onclick = () => { stopRecording(); new Audio(`/api/libraries/${LIB.id}/sounds/${SEL}/audio?t=${Date.now()}`).play(); };
$("delete").onclick = async () => {
  if ($("delete").dataset.sure !== String(SEL)) {        // two clicks: a take cannot be brought back
    $("delete").dataset.sure = SEL; $("delete").textContent = "Really delete?";
    return setTimeout(() => { $("delete").dataset.sure = ""; $("delete").textContent = "Delete the take"; }, 3000);
  }
  $("delete").dataset.sure = ""; $("delete").textContent = "Delete the take";
  stopRecording();
  await api(`/api/libraries/${LIB.id}/sounds/${SEL}`, { method: "DELETE" });
  const s = sound();
  for (const k of ["freq", "cents", "seconds", "at", "video"]) delete s[k];
  s.recorded = false;
  select(SEL);
};
$("tone").onclick = async () => {                        // the note to sing, as an example (not recorded: listening pauses)
  await ensureMic();
  const o = MIC.ctx.createOscillator(), g = MIC.ctx.createGain(), t = MIC.ctx.currentTime;
  o.type = "triangle"; o.frequency.value = midiFreq(sound().midi);
  g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(0.25, t + 0.03); g.gain.setValueAtTime(0.25, t + 1.1);
  g.gain.linearRampToValueAtTime(0, t + 1.3);
  o.connect(g).connect(MIC.ctx.destination); o.start(t); o.stop(t + 1.35);
  REC.muteUntil = performance.now() + 1700; REC.onSince = null;
};

// The last 6 seconds, scrolling to the left: the pitch that is sung against the note asked (the green band is
// "in tune": within a quarter tone), or the loudness when the sound has no note. Red background = being recorded.
const HIST = [];           // one point per tick: {n: sample count, f0, db}
function drawGraph(h, pitched) {
  const now = MIC.n, span = 6 * MIC.sr;
  HIST.push({ n: now, f0: h.f0, db: h.db });
  while (HIST[0].n < now - span) HIST.shift();
  const c = $("graph"), g = c.getContext("2d"), W = c.width, H = c.height;
  const X = (n) => W - (now - n) / span * W;
  g.fillStyle = "#15171a"; g.fillRect(0, 0, W, H);
  if (REC.mode === "rec" || REC.mode === "manual") { g.fillStyle = "rgba(232,105,90,.2)"; g.fillRect(X(REC.start), 0, W, H); }
  g.lineWidth = 3; g.lineJoin = g.lineCap = "round"; g.font = "13px system-ui"; g.textBaseline = "middle";
  if (pitched) {
    const midi = sound().midi, target = midiFreq(midi), Y = (cents) => H / 2 - cents / 250 * (H / 2);
    g.fillStyle = "#1f3d2c"; g.fillRect(0, Y(50), W, Y(-50) - Y(50));
    for (const k of [-2, -1, 0, 1, 2]) {                 // one line per semitone, named
      g.fillStyle = k ? "#2e3138" : "#3f8a60"; g.fillRect(0, Y(100 * k), W, 1);
      g.fillStyle = k ? "#9a9ea8" : "#ecedef"; g.fillText(midiName(midi + k), 6, Y(100 * k) - 9);
    }
    for (let k = 1; k < HIST.length; k++) {
      const a = HIST[k - 1], b = HIST[k];
      if (!a.f0 || !b.f0) continue;
      const ca = 1200 * Math.log2(a.f0 / target), cb = 1200 * Math.log2(b.f0 / target);
      if (Math.abs(ca - cb) > 150) continue;             // a jump: two different notes, not a slide
      g.strokeStyle = Math.abs(cb) <= 50 ? "#5fc98a" : "#f0a23a";
      g.beginPath(); g.moveTo(X(a.n), Y(ca)); g.lineTo(X(b.n), Y(cb)); g.stroke();
    }
  } else {
    const Y = (db) => H - Math.max(0, Math.min(1, (db + 70) / 70)) * H;
    g.strokeStyle = "#5fc98a"; g.beginPath();
    HIST.forEach((p, k) => (k ? g.lineTo(X(p.n), Y(p.db)) : g.moveTo(X(p.n), Y(p.db))));
    g.stroke();
    g.fillStyle = "#9a9ea8"; g.fillText("loud", 6, 12); g.fillText("quiet", 6, H - 12);
  }
  $("heard").textContent = h.f0 ? `I hear ${midiName(freqMidi(h.f0))} (${h.f0.toFixed(0)} Hz)` : h.db > -45 ? "I hear a sound without a note" : "Silence";
}

// ---------- optional picture of the face: one small video per take, kept beside the sound
const VID = { stream: null, rec: null, chunks: [], startN: 0 };
$("video-on").onchange = async () => {
  stopRecording();
  if (!$("video-on").checked) {
    if (VID.stream) VID.stream.getTracks().forEach((t) => t.stop());
    VID.stream = null; $("preview").hidden = true;
    return;
  }
  try {
    VID.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user", width: { ideal: 720 } } });
    $("preview").srcObject = VID.stream; $("preview").hidden = false; $("preview").play();
  } catch (e) { $("video-on").checked = false; status("Camera refused or missing."); }
};
function videoStart() {
  if (!VID.stream || VID.rec) return;
  VID.chunks = [];
  VID.rec = new MediaRecorder(VID.stream);
  VID.rec.ondataavailable = (e) => { if (e.data.size) VID.chunks.push(e.data); };
  VID.rec.onstart = () => { VID.startN = MIC.n; };      // where the video begins, on the microphone's clock
  VID.rec.start();
}
function videoStop() {
  return new Promise((done) => {
    if (!VID.rec) return done(null);
    const rec = VID.rec;
    VID.rec = null;
    rec.onstop = () => done(new Blob(VID.chunks, { type: rec.mimeType }));
    rec.stop();
  });
}

// ------------------------------------------------------------------ rebuilding a sound
$("rb").onsubmit = async (e) => {
  e.preventDefault();
  $("rb-go").disabled = true;
  try {
    const { job } = await api("/api/rebuild", { method: "POST", body: form({ sound: $("rb-file").files[0],
      libs: [...document.querySelectorAll("#rb-libs input:checked")].map((x) => x.value).join(","),
      start: $("rb-start").value || 0, length: $("rb-length").value || 0, seg: $("rb-seg").value, layers: $("rb-layers").value,
      follow: $("rb-follow").checked ? 0.03 : 0, size: $("rb-size").value }) });
    for (;;) {
      const j = await api(`/api/jobs/${job}`);
      $("rb-status").textContent = j.state === "running" ? `Working: ${j.message}…` : j.state === "error" ? `Failed: ${j.message}` : "";
      if (j.state !== "running") break;
      await new Promise((r) => setTimeout(r, 700));
    }
    await loadResults();
  } catch (err) { $("rb-status").textContent = `Failed: ${err.message}`; }
  $("rb-go").disabled = false;
};

async function loadResults() {
  const pct = (x) => `${Math.round(100 * x)} %`;
  $("results").innerHTML = (await api("/api/results")).map((r) => `
    <section class="card result">
      <h3>${esc(r.name)}</h3>
      <div class="muted">${r.id.slice(0, 15)} · with ${esc(r.libraries.join(" + "))} · ${r.seconds} s from ${r.settings.start} s · sounds of at least ${r.settings.seg} s ·
        about ${r.settings.layers} at once · ${r.settings.size}</div>
      <div class="muted">The original</div><audio controls preload="metadata" src="/api/results/${r.id}/target.wav"></audio>
      <div class="muted">Rebuilt with the voice</div><audio controls preload="metadata" src="/api/results/${r.id}/copy.wav"></audio>
      <dl>
        <div><dt>Sounds used</dt><dd>${r.sounds_used} of ${r.takes}</dd></div>
        <div><dt>At once</dt><dd>${r.at_once} on average, ${r.max_at_once} at most</dd></div>
        <div><dt>Mean length of a sound</dt><dd>${r.mean_length_s} s</dd></div>
        <div><dt>Extra</dt><dd>${pct(r.extra)}</dd></div>
        <div><dt>Missing</dt><dd>${pct(r.missing)}</dd></div>
      </dl>
      <a href="/api/results/${r.id}/copy.wav" download>Download the rebuilt sound</a>
    </section>`).join("");
}

loadLibs();
