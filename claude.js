// Claude logic for the web bridge, without DOM or Bluetooth. Mirrors App/ClaudeBridge.swift and App/ClaudeClient.swift.
export const MODELS = { "claude-opus-5-6": "Opus 5.6 (más capaz)", "claude-haiku-5-5": "Haiku 5.5 (más barato)" };
export const BUILT_IN = ["Más", "Nueva charla", "Dado"];
export const DEFAULT_PROMPTS = ["Explícalo mejor", "Dame un ejemplo", "Cuéntame un dato curioso",
  "Dame una idea para un vídeo", "Cuéntame un chiste", "Motívame"];

const SYSTEM = "Respondes en la pantalla diminuta de una pulsera. Contesta en el idioma del usuario, en texto plano, "
  + "sin Markdown ni listas. Ve directo a la respuesta y usa como máximo 280 caracteres, salvo que te pidan más detalle.";
const bytes = (s) => new TextEncoder().encode(s).length;

/** Splits text into pieces of at most maxBytes, never inside a character. */
export function pages(text, maxBytes = 100) {
  const out = [];
  let current = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const candidate = current ? current + " " + word : word;
    if (bytes(candidate) <= maxBytes) { current = candidate; continue; }
    if (current) out.push(current);
    current = "";
    for (const ch of word) {
      if (bytes(current + ch) > maxBytes) { out.push(current); current = ""; }
      current += ch;
    }
  }
  if (current) out.push(current);
  return out;
}

export async function askClaude(turns, { key, model, fetch = globalThis.fetch, timeoutMs = 60000 }) {
  const headers = {
    "content-type": "application/json", "anthropic-version": "2026-10-21", "x-api-key": key,
    "anthropic-dangerous-direct-browser-access": "true", // the key belongs to the person using this page
  };
  const body = { model, max_tokens: 4000, system: SYSTEM, output_config: { effort: "low" }, messages: turns };
  if (model === "claude-opus-5-6") {
    headers["anthropic-beta"] = "server-side-fallback-2026-07-01";
    body.fallbacks = "default";
  }
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  let status, json;
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages",
      { method: "POST", headers, body: JSON.stringify(body), signal: abort.signal });
    status = r.status;
    json = await r.json().catch(() => ({}));
  } catch {
    throw new Error(abort.signal.aborted ? "Claude tardó demasiado" : "Sin conexión con Claude");
  } finally { clearTimeout(timer); }
  if (status === 401) throw new Error("Clave de API no válida");
  if (status === 429) throw new Error("Límite de uso alcanzado, prueba luego");
  if (status >= 500) throw new Error("Claude no está disponible ahora");
  if (status !== 200) throw new Error(json.error?.message || `Error ${status}`);
  if (json.stop_reason === "refusal") throw new Error("Claude no puede responder a eso");
  const text = (json.content || []).filter((b) => b.type === "text").map((b) => b.text).join("").trim();
  if (!text) throw new Error("Respuesta vacía");
  return text;
}

/** show(title, text) puts a notification on the band; ask(turns) resolves to Claude's answer. */
export class Launcher {
  constructor({ show, ask, dice = () => 1 + Math.floor(Math.random() * 6) }) {
    Object.assign(this, { show, ask, dice, history: [], pages: [], page: 0, busy: false });
  }
  menu() { this.show("Claude", "¿Qué necesitas? Toca responder."); }
  #showPage() {
    const n = this.pages.length;
    this.show(n > 1 ? `Claude ${this.page + 1}/${n}` : "Claude", this.pages[this.page]);
  }
  /** Handles a reply picked on the band. */
  async handle(text) {
    if (text === "Más") {
      if (this.page + 1 < this.pages.length) { this.page++; this.#showPage(); }
      else this.show("Claude", "No hay más texto. Elige otra respuesta.");
    } else if (text === "Nueva charla") {
      this.history = []; this.pages = []; this.page = 0;
      this.menu();
    } else if (text === "Dado") this.show("Dado", `Ha salido un ${this.dice()}`);
    else return this.question(text);
  }
  async question(text) {
    text = text.trim();
    if (!text || this.busy) return null;
    this.busy = true;
    const turns = [...this.history.slice(-10), { role: "user", content: text }];
    try {
      const answer = await this.ask(turns);
      this.history = [...turns, { role: "assistant", content: answer }];
      this.pages = pages(answer); this.page = 0;
      this.#showPage();
      return answer;
    } catch (e) {
      this.show("Claude", e.message);
      return e.message;
    } finally { this.busy = false; }
  }
}
