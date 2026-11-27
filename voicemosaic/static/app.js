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
  const all = libs.reduce((n, l) => n + l.recorded, 0);
  $("lib-count").textContent = !libs.length ? "No library yet: create your first one below."
    : `You have ${libs.length} ${libs.length > 1 ? "libraries" : "library"}, ${all} recorded sound${all === 1 ? "" : "s"} in all.`;
  const ticked = new Set([...document.querySelectorAll("#rb-libs input:checked")].map((x) => x.value));
  const first = (libs.find((l) => l.recorded) || {}).id;            // by default, the first library that has sounds
  $("rb-libs").innerHTML = libs.map((l) => `<label class="check"><input type="checkbox" value="${l.id}" data-name="${esc(l.name)}"
    ${l.recorded ? "" : "disabled"} ${l.recorded && (ticked.size ? ticked.has(l.id) : l.id === first) ? "checked" : ""}>
    ${esc(l.name)} <span class="muted">${l.recorded ? count(l) : "empty"}</span></label>`).join("");
  rbSummary();
  $("new").hidden = libs.length > 0;
  if (libs.length) await openLib($("lib").value);
}

function rbSummary() {                                   // what the closed drop-down says
  const on = [...document.querySelectorAll("#rb-libs input:checked")].map((x) => x.dataset.name);
  $("rb-summary").textContent = !on.length ? "Choose one or more libraries" : on.length <= 2 ? on.join(" + ") : `${on.length} libraries`;
}
$("rb-libs").onchange = rbSummary;
document.addEventListener("click", (e) => { if (!$("rb-drop").contains(e.target)) $("rb-drop").open = false; });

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

const average = (xs) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
const marks = (xs) => xs.filter((x) => x.recorded && x.mark != null).map((x) => x.mark);

function select(i) {
  SEL = i;
  const s = sound();
  $("group").value = s.group;
  const done = LIB.sounds.filter((x) => x.recorded), all = average(marks(LIB.sounds));
  $("progress").textContent = `${done.length} of ${LIB.sounds.length} sounds recorded` + (all === null ? "" : ` · average mark ${all}/100`);
  // the series, each with what is done and its average mark
  $("series").innerHTML = "";
  for (const g of [...new Set(LIB.sounds.map((x) => x.group))]) {
    const xs = LIB.sounds.filter((x) => x.group === g), n = xs.filter((x) => x.recorded).length, avg = average(marks(xs));
    const b = document.createElement("button");
    b.className = "sess" + (g === s.group ? " sel" : "") + (n === xs.length ? " full" : "");
    b.innerHTML = `<span class="t">${esc(g)}</span><span class="n">${n}/${xs.length}</span>` +
      `<span class="avg${avg !== null && avg < 70 ? " low" : ""}">${avg === null ? "" : avg}</span>`;
    b.onclick = () => { stopRecording(); select((xs.find((x) => !x.recorded) || xs[0]).id); };
    $("series").append(b);
  }
  // the sounds of this series, each with its mark
  const inGroup = LIB.sounds.filter((x) => x.group === s.group);
  $("chips-title").textContent = s.group;
  $("chips").innerHTML = "";
  for (const x of inGroup) {
    const b = document.createElement("button"), bad = x.mark != null ? x.mark < 70 : Math.abs(x.cents || 0) > 50;
    b.className = "chip" + (x.recorded ? (bad ? " warn" : " done") : "") + (x.id === i ? " sel" : "");
    b.innerHTML = `<b>${esc(x.note || x.sound)}</b><small>${!x.recorded ? "&nbsp;" : x.mark != null ? x.mark : "✓"}</small>`;
    b.onclick = () => { stopRecording(); select(x.id); };
    $("chips").append(b);
  }
  $("ask").innerHTML = s.midi !== null ? `Sing <em>${esc(s.say)}</em> on <em>${s.note}</em>` : `Make the sound <em>${esc(s.say)}</em>`;
  $("tone").disabled = s.midi === null;
  drone();
  $("replay").hidden = $("delete").hidden = !s.recorded;
  $("delete").textContent = "Delete"; delete $("delete").dataset.sure;
  const name = s.note ? `${s.note}, “${s.say}”` : `“${s.say}”`;
  $("take-info").textContent = !s.recorded ? `${name}: not recorded yet.` : `${name}: ` +
    [s.mark != null ? `mark ${s.mark}/100` : "", s.cents !== undefined ? `${s.cents > 0 ? "+" : ""}${s.cents} cents` : "", `${s.seconds} s`].filter(Boolean).join(" · ");
  $("held").style.width = "0";
  if (!MIC.ctx) { idleGraph(); micEarly(); }
}

function idleGraph() {                                   // before the microphone is on
  const c = $("graph"), g = c.getContext("2d");
  g.fillStyle = "#15171a"; g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = "#9a9ea8"; g.font = "15px system-ui"; g.textAlign = "center"; g.textBaseline = "middle";
  g.fillText("Press Record: your pitch is drawn here as you sing", c.width / 2, c.height / 2);
  g.textAlign = "start";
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
let MEASURED = false;                                    // the range has been sung in this form
const rangeHow = () => document.querySelector("[name=range-how]:checked").value;
for (const r of document.querySelectorAll("[name=range-how]")) r.onchange = () => newCount();
async function newCount() {                              // the languages, and how many sounds this range asks for
  const voice = $("new-kind").value === "voice";
  $("new-notes").hidden = !voice;
  $("new").querySelector("[type=submit]").disabled = false;
  if (!voice) { $("new-count").textContent = ""; return; }
  const known = rangeHow() === "known";
  $("range-known").hidden = !known; $("range-measure").hidden = known;
  const [low, high] = [$("new-low").value, $("new-high").value].map(Number).sort((a, b) => a - b);
  const langs = await api(`/api/languages?low=${low}&high=${high}`);
  const mine = $("new-lang").value || localStorage.getItem("lang") || (navigator.language || "en").slice(0, 2);
  $("new-lang").innerHTML = langs.map((l) => `<option value="${l.id}">${esc(l.name)}</option>`).join("");
  $("new-lang").value = langs.some((l) => l.id === mine) ? mine : "en";
  const ready = known || MEASURED;                     // nothing to create before the range is given or measured
  $("new").querySelector("[type=submit]").disabled = !ready;
  $("new-count").textContent = ready ? `${langs.find((l) => l.id === $("new-lang").value).sounds} sounds to record` : "";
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
    MEASURED = false; $("range-go").textContent = "Start"; $("range-result").hidden = true;
    $("range-status").textContent = "You will sing your lowest note, then your highest.";
    await loadLibs(l.id);
  } catch (err) { $("new-count").textContent = err.message; }
};

// "Find my range": the lowest note held, then the highest; each is kept once it has been held for 0.7 s
let MEASURE = null;        // {resolve, midi heard, since when}
const heldNote = () => new Promise((resolve) => { MEASURE = { resolve, midi: null, since: 0 }; });
$("range-go").onclick = async () => {
  const say = (t) => { $("range-status").textContent = t; };
  try { await ensureMic(); } catch (e) { return say(e.message); }
  $("range-go").disabled = true; $("range-result").hidden = true;
  say("Sing your lowest note and hold it…");
  const low = await heldNote();
  $("new-low").value = low;
  say(`Lowest: ${midiName(low)}. Take a breath…`);
  await new Promise((r) => setTimeout(r, 1500));
  say(`Lowest: ${midiName(low)}. Now sing your highest note and hold it…`);
  let high = await heldNote();
  while (high <= low + 4) { say(`That was ${midiName(high)}, too close to your lowest. Sing your highest note…`); high = await heldNote(); }
  $("new-high").value = high;
  say("Measured:"); $("range-result").textContent = `${midiName(low)} to ${midiName(high)}`; $("range-result").hidden = false;
  $("range-go").disabled = false; $("range-go").textContent = "Measure again";
  MEASURED = true;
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
  try { await plugMic(); }
  catch (e) { MIC.ctx.close(); MIC.ctx = null; throw e; }     // refused: the next press asks again, nothing stays half open
  await fillMics();
  setInterval(tick, 60);
}

// The graph is live as soon as the page may listen (microphone already allowed), without waiting for "Record".
async function micEarly() {
  if (MIC.ctx || MIC.opening) return;
  try {
    if ((await navigator.permissions.query({ name: "microphone" })).state !== "granted") return;
    MIC.opening = true;
    await ensureMic();
  } catch (e) { /* the Record button will ask */ } finally { MIC.opening = false; }
}
document.addEventListener("pointerdown", () => { if (MIC.ctx && MIC.ctx.state !== "running") MIC.ctx.resume(); else micEarly(); });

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
  drone();
}

// The note to sing, held in the headphones for as long as the app listens or records (option). On loudspeakers the
// microphone would hear it and take it for the voice, hence the headphones.
let DRONE = null;        // {osc, gain}
function drone() {
  const s = LIB && SEL !== null ? sound() : null;
  const on = $("drone-on").checked && MIC.ctx && s && s.midi !== null && ["wait", "rec", "manual"].includes(REC.mode);
  if (!on) {
    if (DRONE) { const d = DRONE, t = MIC.ctx.currentTime; DRONE = null; d.gain.gain.setTargetAtTime(0, t, 0.03); d.osc.stop(t + 0.3); }
    return;
  }
  const t = MIC.ctx.currentTime;
  if (!DRONE) {
    DRONE = { osc: MIC.ctx.createOscillator(), gain: MIC.ctx.createGain() };
    DRONE.osc.type = "triangle"; DRONE.gain.gain.value = 0;
    DRONE.osc.connect(DRONE.gain).connect(MIC.ctx.destination); DRONE.osc.start();
    DRONE.gain.gain.setTargetAtTime(0.15, t, 0.05);
  }
  DRONE.osc.frequency.value = midiFreq(s.midi);
}
$("drone-on").onchange = () => { localStorage.setItem("drone", $("drone-on").checked ? "1" : ""); drone(); };
$("drone-on").checked = localStorage.getItem("drone") === "1";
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
    const what = r.note ? `${r.note}${r.mark != null ? `, ${r.mark}/100` : ""}${r.cents !== undefined ? `, ${r.cents > 0 ? "+" : ""}${r.cents} cents` : ""}` : `“${r.say}”`;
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
    return setTimeout(() => { $("delete").dataset.sure = ""; $("delete").textContent = "Delete"; }, 3000);
  }
  $("delete").dataset.sure = ""; $("delete").textContent = "Delete";
  stopRecording();
  await api(`/api/libraries/${LIB.id}/sounds/${SEL}`, { method: "DELETE" });
  const s = sound();
  for (const k of ["freq", "cents", "mark", "seconds", "at", "video"]) delete s[k];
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
  let heard = h.db > -45 ? "A sound without a note" : "Silence", cls = "";
  if (h.f0) {
    const m = freqMidi(h.f0), near = Math.round(m);
    heard = `You sing ${midiName(near)}`;
    if (pitched) {
      const c = Math.round(100 * (m - sound().midi));
      cls = Math.abs(c) <= 50 ? "ok" : "off";
      heard += near !== sound().midi ? `: go ${c < 0 ? "up" : "down"} to ${sound().note}`
        : Math.abs(c) <= 15 ? ": right on the note" : `: ${Math.abs(c)} cents too ${c < 0 ? "low" : "high"}`;
    }
  }
  $("heard").textContent = heard; $("heard").className = cls;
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
// The sound chosen can be played here, and the part to rebuild picked by ear: "Start here" / "End here" take the
// position of the player. The file is read by the browser itself, nothing is sent before "Rebuild".
const RBA = $("rb-audio");
let rbStop = null;                                       // while "Play the chosen part" runs: where to stop (s)
function rbInfo() {
  const d = RBA.duration, a = Number($("rb-start").value) || 0, n = Number($("rb-length").value) || 0;
  if (!isFinite(d)) { $("rb-info").textContent = ""; return; }
  const b = n > 0 ? Math.min(d, a + n) : d;
  $("rb-info").textContent = `Whole sound: ${d.toFixed(1)} s · chosen part: ${a.toFixed(1)} to ${b.toFixed(1)} s (${Math.max(0, b - a).toFixed(1)} s)`;
}
$("rb-file").onchange = () => {
  const f = $("rb-file").files[0];
  if (RBA.src) URL.revokeObjectURL(RBA.src);
  $("rb-listen").hidden = !f; rbStop = null;
  if (f) RBA.src = URL.createObjectURL(f); else RBA.removeAttribute("src");
};
RBA.onloadedmetadata = rbInfo;
RBA.onerror = () => { if (RBA.src) $("rb-info").textContent = "This browser cannot play this file (it can still be rebuilt)."; };
RBA.ontimeupdate = () => { if (rbStop !== null && RBA.currentTime >= rbStop) { RBA.pause(); rbStop = null; } };
RBA.onpause = () => { rbStop = null; };
$("rb-start").oninput = $("rb-length").oninput = rbInfo;
$("rb-here").onclick = () => {
  const a = Number($("rb-start").value) || 0, n = Number($("rb-length").value) || 0, t = Math.round(RBA.currentTime * 10) / 10;
  $("rb-start").value = t;
  if (n > 0) $("rb-length").value = Math.max(1, Math.round((a + n - t) * 10) / 10);      // the end stays where it was
  rbInfo();
};
$("rb-end").onclick = () => {
  const a = Number($("rb-start").value) || 0, t = RBA.currentTime;
  if (t - a < 0.5) { $("rb-info").textContent = "The end must come after the start."; return; }
  $("rb-length").value = Math.round((t - a) * 10) / 10; rbInfo();
};
$("rb-part").onclick = async () => {
  const a = Number($("rb-start").value) || 0, n = Number($("rb-length").value) || 0;
  RBA.currentTime = a; rbStop = n > 0 ? a + n : null;
  if (RBA.paused) await RBA.play();
};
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
        <div><dt>As the ear judges it</dt><dd>${pct(r.heard_extra)} extra, ${pct(r.heard_missing)} missing</dd></div>
        <div><dt>Strict, on the spectrogram</dt><dd>${pct(r.extra)} extra, ${pct(r.missing)} missing</dd></div>
      </dl>
      <a href="/api/results/${r.id}/copy.wav" download>Download the rebuilt sound</a>
    </section>`).join("");
}

loadLibs();
