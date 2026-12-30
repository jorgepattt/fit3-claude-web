// Page logic: Bluetooth link to the band plus the Claude launcher.
import * as P from "./fit3.js";
import { MODELS, BUILT_IN, DEFAULT_PROMPTS, Launcher, askClaude } from "./claude.js";

const $ = (id) => document.getElementById(id);
const SERVICE_UUID = "00001a1a-0000-1000-8000-00805f9b34fb";
const MAX_FRAME = 180;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const store = {
  get: (k) => { try { return localStorage.getItem("fit3claude." + k); } catch { return null; } },
  set: (k, v) => { try { v == null ? localStorage.removeItem("fit3claude." + k) : localStorage.setItem("fit3claude." + k, v); } catch {} },
};

const lines = [];
function log(s) {
  lines.push(new Date().toISOString().slice(11, 23) + "  " + s);
  if (lines.length > 400) lines.shift();
  $("log").textContent = lines.slice().reverse().join("\n");
}
const status = (s) => { $("status").textContent = s; log("== " + s); };

// --- Settings ---
let key = store.get("key") || "";
const prompts = () => $("prompts").value.split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 20 - BUILT_IN.length);
for (const [id, label] of Object.entries(MODELS)) $("model").add(new Option(label, id));
$("model").value = MODELS[store.get("model")] ? store.get("model") : Object.keys(MODELS)[0];
$("model").onchange = () => store.set("model", $("model").value);
$("prompts").value = store.get("prompts") ?? DEFAULT_PROMPTS.join("\n");
$("remember").checked = !!key;
function refresh() {
  $("keyInfo").textContent = !key ? "Todavía no hay clave."
    : store.get("key") ? "Clave guardada en este navegador." : "Clave lista. Se olvidará al cerrar la página.";
  $("ask").disabled = !key || launcher.busy;
  $("ask").textContent = launcher.busy ? "Pensando…" : "Preguntar";
  $("menu").disabled = !ready;
}
$("saveKey").onclick = () => {
  const typed = $("key").value.trim();
  if (typed) key = typed;
  $("key").value = "";
  store.set("key", $("remember").checked && key ? key : null);
  refresh();
};
$("forgetKey").onclick = () => { key = ""; $("key").value = ""; $("remember").checked = false; store.set("key", null); refresh(); };

// --- Claude ---
const ours = new Set(); // only replies to our own notifications may reach Claude
const launcher = new Launcher({
  show(title, text) {
    if (!ready) return;
    const sequence = seq++;
    ours.add(sequence);
    send(P.SERVICE.NOTIFICATIONS, P.newNotification({ sequence, title, text, appName: "Claude",
      packageName: "com.fit3bridge.claude", whenMillis: Date.now(), appId: 25, category: "msg", canReply: true }));
  },
  async ask(turns) {
    if (!key) throw new Error("Falta la clave de API en la página");
    return askClaude(turns, { key, model: $("model").value });
  },
});
async function run(work) {
  const job = work();
  refresh();
  const answer = await job;
  if (answer) $("answer").textContent = answer;
  refresh();
}
$("ask").onclick = () => {
  const text = $("question").value;
  if (!text.trim() || launcher.busy) return;
  $("question").value = "";
  run(() => launcher.question(text));
};
$("menu").onclick = () => launcher.menu();
const sendPrompts = () => send(P.QUICK_MESSAGES, P.setQuickReplies([...BUILT_IN, ...prompts()]));
$("savePrompts").onclick = () => {
  store.set("prompts", prompts().join("\n"));
  $("prompts").value = prompts().join("\n");
  if (ready) { sendPrompts(); status("Preguntas enviadas a la pulsera"); }
};

// --- Band ---
let device, writeChar, notifyChar, withResponse = true, mtu = 0, ready = false, stage = 0, linking = false, greeted = false;
let seq = Date.now() % 1000000 + 1, session = 0, writing = false;
const asm = new P.Reassembler();
const queue = [];

async function pump() {
  if (writing) return;
  writing = true;
  const mine = session;
  try {
    while (queue.length && mine === session) {
      const data = new Uint8Array(queue.shift());
      if (withResponse) await writeChar.writeValueWithResponse(data);
      else { await writeChar.writeValueWithoutResponse(data); await sleep(80); }
    }
  } catch (e) { log(`write error: ${e?.name} ${e?.message}`); }
  writing = false;
  if (queue.length && mine !== session) pump();
}
function send(service, message) {
  if (!mtu) return;
  log(`TX ${service} (${message.length} bytes)`);
  queue.push(...P.encodeMessage(service, message, mtu, MAX_FRAME));
  pump();
}
const initSettings = () => P.initSettingsRequest(new Date(), -new Date().getTimezoneOffset() * 60, 13,
  !new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions().hour12);

function beginSetup() {
  const mine = session;
  status("Preparando la pulsera…");
  setTimeout(() => { if (mine === session) { stage = 1; send(P.SERVICE.OOBE, P.watchInfoRequest); } }, 220);
  setTimeout(() => { if (mine === session) send(P.SERVICE.NOTIFICATIONS, P.iconCapabilityRequest); }, 650);
}
function onFrame(data) {
  if (P.isCapabilityRequest(data)) {
    mtu = P.negotiatedTransportMtu(data);
    store.set("mtu", String(mtu));
    queue.push(P.capabilityResponse(data)); pump();
    beginSetup();
    return;
  }
  let frame;
  try { frame = P.decodeFrame(data); } catch { log(`RX no reconocido (${data.length} bytes)`); return; }
  const m = asm.push(frame);
  if (!m) return;
  log(`RX ${m.service} (${m.message.length} bytes)`);
  if (m.service === P.SERVICE.OOBE) {
    const id = P.oobeResponseId(m.message);
    if (id !== stage) return;
    stage++;
    if (id === 1) send(1, P.deviceStatusRequest);
    else if (id === 2) send(1, initSettings());
    else if (id === 3) send(1, P.userAgreementRequest);
    else if (id === 4) connected();
  } else if (m.service === P.SERVICE.SETTINGS) {
    const b = P.parseBattery(m.message);
    if (b) $("info").textContent = `Batería ${b.percent} %${b.charging ? " (cargando)" : ""}. Deja esta página abierta y la pantalla encendida.`;
  } else if (m.service === P.SERVICE.NOTIFICATIONS) {
    const ack = P.parseAck(m.message);
    if (ack && !ack.accepted) log("La pulsera rechazó un aviso");
    const reply = P.parseReply(m.message);
    if (reply && ours.has(reply.sequence)) run(() => launcher.handle(reply.text));
  }
}
function connected() {
  const mine = session;
  ready = true;
  status("Conectada ✅");
  refresh();
  keepAwake();
  setTimeout(() => { if (mine === session) send(P.SERVICE.SETTINGS, P.batteryRequest); }, 300);
  setTimeout(() => { if (mine === session) sendPrompts(); }, 600);
  if (!greeted) { greeted = true; setTimeout(() => { if (mine === session) launcher.menu(); }, 1200); }
}
function reset() {
  session++; ready = false; mtu = 0; stage = 0; queue.length = 0; asm.reset(); refresh();
}
const onNotify = (e) => { const v = e.target.value; onFrame(Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength))); };

async function link() {
  reset();
  linking = true;
  try {
    const mine = session;
    status("Conectando…");
    const server = await device.gatt.connect();
    const service = await server.getPrimaryService(SERVICE_UUID);
    notifyChar = await service.getCharacteristic(P.GATT.notify);
    writeChar = await service.getCharacteristic(P.GATT.write);
    withResponse = !!writeChar.properties.write;
    notifyChar.removeEventListener("characteristicvaluechanged", onNotify);
    notifyChar.addEventListener("characteristicvaluechanged", onNotify);
    status("Si sale un código, compara y acepta en la pulsera y en el teléfono");
    // Pairing needs time for a person to confirm on both sides.
    const deadline = Date.now() + 90000;
    for (;;) {
      try { await notifyChar.startNotifications(); break; }
      catch (e) {
        log(`startNotifications: ${e?.name} ${e?.message}`);
        if (Date.now() > deadline || !device.gatt.connected) throw e;
        await sleep(3000);
      }
    }
    // A band that remembers the session may skip the handshake: reuse the last size.
    setTimeout(() => {
      const last = Number(store.get("mtu"));
      if (mine === session && !mtu && last > 0) { mtu = last; log("sin saludo: se reutiliza la sesión"); beginSetup(); }
    }, 6000);
    setTimeout(() => { if (mine === session && !ready) status("La pulsera no responde. Restablécela y vuelve a conectar"); }, 20000);
  } finally { linking = false; }
}
async function onDisconnect() {
  if (linking) return;
  reset();
  for (let i = 1; i <= 5; i++) {
    status(`Conexión perdida. Reintentando (${i} de 5)…`);
    await sleep(2000 * i);
    if (linking || device.gatt.connected) return;
    try { await link(); return; } catch (e) { log(`reconexión: ${e?.name} ${e?.message}`); }
  }
  status("Desconectada. Toca Conectar para volver a intentarlo");
}
$("connect").onclick = async () => {
  if (!navigator.bluetooth) { status("Este navegador no puede usar Bluetooth. Abre la página en Bluefy"); return; }
  if (linking) return;
  $("connect").disabled = true;
  try {
    const chosen = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: [SERVICE_UUID] });
    device?.removeEventListener("gattserverdisconnected", onDisconnect);
    if (device?.gatt.connected) { device.gatt.disconnect(); await sleep(1000); }
    device = chosen;
    device.addEventListener("gattserverdisconnected", onDisconnect);
    await link();
  } catch (e) {
    status(e?.name === "NotFoundError" ? "No elegiste ninguna pulsera" : `No se pudo conectar: ${e?.message || e}`);
  } finally { $("connect").disabled = false; }
};

// --- Keep the screen on while connected ---
let lock = null;
async function keepAwake() {
  if (!ready || lock || document.visibilityState !== "visible") return;
  try {
    lock = await navigator.wakeLock.request("screen");
    lock.addEventListener("release", () => { lock = null; });
  } catch { log("No se pudo mantener la pantalla encendida: ajusta el bloqueo automático del iPhone"); }
}
document.addEventListener("visibilitychange", keepAwake);

$("copy").onclick = async () => {
  try { await navigator.clipboard.writeText(lines.join("\n")); $("copy").textContent = "Copiado"; }
  catch { $("copy").textContent = "No se pudo copiar"; }
};
refresh();
