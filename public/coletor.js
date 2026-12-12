// Escaneamento pelo celular: câmera no navegador → cada código vai para o
// servidor na hora (aparece ao vivo no computador) → "Enviar para impressão".

const $ = (selector) => document.querySelector(selector);
const money = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const qty = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 3 });
const STORE_KEY = "buscaPreco.coleta";

let collection = null; // { id, operator, status, items }
let stream = null;
let detector = null;
let scanning = false;
let paused = false;
let busy = false;
let lastAccepted = { code: null, at: 0 };
let candidate = { code: null, at: 0 };

// ---------- utilitários ----------

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

async function api(path, options = {}) {
  const response = await window.bpFetch(path, {
    ...options,
    headers: options.body ? { "content-type": "application/json" } : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || `Falha (${response.status}).`), { status: response.status });
  return data;
}

function save() {
  try {
    if (collection && collection.status === "aberta") {
      localStorage.setItem(STORE_KEY, JSON.stringify({ id: collection.id, operator: collection.operator }));
    } else localStorage.removeItem(STORE_KEY);
    if (collection?.operator) localStorage.setItem(`${STORE_KEY}.operador`, collection.operator);
  } catch {
    // sem armazenamento: a coleta continua no servidor
  }
}

function load() {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY) ?? "null");
  } catch {
    return null;
  }
}

let toastTimer = null;
function toast(message, kind = "") {
  const box = $("#toast");
  box.textContent = message;
  box.className = `toast ${kind}`;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.hidden = true; }, 2600);
}

// Bipe e vibração confirmando a leitura (ou avisando problema).
let audio = null;
function feedback(ok) {
  try {
    audio ??= new (window.AudioContext || window.webkitAudioContext)();
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.frequency.value = ok ? 1320 : 330;
    gain.gain.value = 0.12;
    osc.connect(gain).connect(audio.destination);
    osc.start();
    osc.stop(audio.currentTime + (ok ? 0.09 : 0.28));
  } catch {
    // sem som
  }
  navigator.vibrate?.(ok ? 60 : [120, 60, 120]);
}

function show(screen) {
  for (const id of ["start-screen", "scan-screen", "done-screen"]) $(`#${id}`).hidden = id !== screen;
  if (screen === "scan-screen") startCamera();
  else stopCamera();
}

// ---------- início ----------

$("#start-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const operator = $("#operator").value.trim();
  if (!operator) return;
  try {
    collection = await api("/api/coletas", { method: "POST", body: JSON.stringify({ operador: operator }) });
    save();
    renderCollection();
    show("scan-screen");
  } catch (error) {
    $("#start-msg").textContent = error.message;
  }
});

$("#new-button").addEventListener("click", () => {
  collection = null;
  save();
  $("#last-card").hidden = true;
  show("start-screen");
  $("#operator").focus();
});

// ---------- lista ----------

function renderCollection() {
  $("#operator-label").textContent = collection?.operator ?? "";
  const items = collection?.items ?? [];
  $("#count").textContent = items.length;
  $("#items").replaceChildren(...items.map((item) => el("li", { class: item.status === "nao_encontrado" ? "missing" : "" },
    el("div", { class: "info" },
      el("span", { class: "name" }, item.description || "Código não cadastrado"),
      el("span", { class: "sub" }, `${item.barcode}${item.reads > 1 ? ` · lido ${item.reads}×` : ""}`)),
    el("button", { type: "button", class: "remove", title: "Remover", onclick: () => removeItem(item) }, "✕"))));
  $("#send-button").disabled = !items.some((item) => item.status === "pendente");
  $("#send-button").textContent = items.length ? `Enviar ${items.filter((i) => i.status === "pendente").length} para impressão` : "Enviar para impressão";
}

async function removeItem(item) {
  try {
    collection = await api(`/api/coletas/${collection.id}/itens/${item.id}`, { method: "DELETE" });
    renderCollection();
  } catch (error) {
    toast(error.message, "error");
  }
}

function renderLast(result) {
  const card = $("#last-card");
  card.hidden = false;
  if (!result.found) {
    card.className = "last warn";
    card.replaceChildren(el("strong", {}, "Código não cadastrado"), el("span", { class: "sub" }, result.item.barcode),
      el("span", { class: "note" }, "Não será impresso. Confira o código ou remova da lista."));
    return;
  }
  const p = result.product;
  const lines = [
    el("strong", {}, p.description),
    el("div", { class: "prices" },
      el("span", {}, "Varejo ", el("b", {}, money.format(p.retailPrice ?? 0))),
      p.wholesale ? el("span", {}, "Atacado ", el("b", {}, money.format(p.wholesale.price)), ` a partir de ${qty.format(p.wholesale.minQuantity)} ${p.unit || "UN"}`) : null,
      p.offerPrice ? el("span", { class: "offer" }, "Oferta ", el("b", {}, money.format(p.offerPrice))) : null),
    el("span", { class: "tag" }, p.labelModel === "atacado" ? "Etiqueta de atacado" : "Etiqueta de varejo"),
  ];
  if (p.invalidPrice) lines.push(el("span", { class: "note bad" }, `${p.invalidPrice}: NÃO será impresso.`));
  if (p.printedAt) lines.push(el("span", { class: "note" }, `Etiqueta com este preço já saiu em ${new Date(p.printedAt).toLocaleDateString("pt-BR")}. Será impressa de novo.`));
  if (result.item.reads > 1) lines.push(el("span", { class: "note" }, `Já estava na lista (lido ${result.item.reads}×). Vai uma etiqueta só.`));
  card.className = `last ${p.invalidPrice ? "warn" : "ok"}`;
  card.replaceChildren(...lines);
}

// ---------- leitura ----------

async function submitCode(code, source) {
  const ean = String(code).replace(/\D/g, "");
  if (ean.length < 8 || ean.length > 14) {
    toast("Código inválido", "error");
    return;
  }
  const now = Date.now();
  // a câmera lê o mesmo código várias vezes por segundo: ignora repetição imediata
  if (source === "camera" && lastAccepted.code === ean && now - lastAccepted.at < 3000) return;
  lastAccepted = { code: ean, at: now };
  busy = true;
  try {
    const result = await api(`/api/coletas/${collection.id}/leituras`, { method: "POST", body: JSON.stringify({ codigo: ean }) });
    feedback(result.found && !result.product?.invalidPrice);
    renderLast(result);
    collection = await api(`/api/coletas/${collection.id}`);
    renderCollection();
  } catch (error) {
    feedback(false);
    toast(error.message, "error");
    if (error.status === 409) {
      collection = await api(`/api/coletas/${collection.id}`).catch(() => null);
      if (collection?.status !== "aberta") show("start-screen");
    }
  } finally {
    busy = false;
  }
}

$("#manual-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const code = $("#manual-code").value;
  $("#manual-code").value = "";
  submitCode(code, "manual");
});

// ---------- câmera ----------

async function startCamera() {
  if (scanning) return;
  const secure = window.isSecureContext && navigator.mediaDevices?.getUserMedia;
  if (!secure) {
    noCamera("A câmera ao vivo só abre em endereço seguro (https).");
    offerHttps();
    return;
  }
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
  } catch (error) {
    noCamera(error.name === "NotAllowedError"
      ? "A câmera foi bloqueada. Libere a câmera para este site nas configurações do navegador."
      : `Não foi possível abrir a câmera (${error.message}).`);
    return;
  }
  const video = $("#video");
  video.srcObject = stream;
  await video.play().catch(() => {});
  $("#camera-box").hidden = false;
  $("#no-camera").hidden = true;
  const track = stream.getVideoTracks()[0];
  const caps = track.getCapabilities?.() ?? {};
  $("#torch-button").hidden = !caps.torch;

  if ("BarcodeDetector" in window) {
    try {
      const formats = await window.BarcodeDetector.getSupportedFormats();
      const wanted = ["ean_13", "ean_8", "upc_a", "upc_e"].filter((f) => formats.includes(f));
      if (wanted.length) detector = new window.BarcodeDetector({ formats: wanted });
    } catch {
      detector = null;
    }
  }
  $("#camera-msg").textContent = "Aponte a câmera para o código de barras da etiqueta.";
  scanning = true;
  paused = false;
  loop();
}

function stopCamera() {
  scanning = false;
  stream?.getTracks().forEach((track) => track.stop());
  stream = null;
}

function noCamera(message) {
  $("#camera-box").hidden = true;
  $("#no-camera").hidden = false;
  $("#no-camera-text").textContent = `${message} Você pode fotografar o código ou digitá-lo.`;
  $("#camera-msg").textContent = "";
}

// Abrindo pelo endereço http, oferece o mesmo endereço em https (câmera ao vivo).
async function offerHttps() {
  try {
    const status = await api("/api/status");
    const target = (status.network?.https ?? []).find((u) => u.includes(location.hostname)) ?? status.network?.https?.[0];
    if (target) {
      $("#https-link").href = `${target}/coletor`;
      $("#https-link").hidden = false;
    }
  } catch {
    // sem https disponível
  }
}

const canvas = document.createElement("canvas");
const context = canvas.getContext("2d", { willReadFrequently: true });

async function readFrame() {
  const video = $("#video");
  if (!video.videoWidth) return null;
  if (detector) {
    const codes = await detector.detect(video);
    return codes[0]?.rawValue ?? null;
  }
  // Leitor próprio: recorta a faixa do meio (onde fica a guia) e reduz para ~900px.
  const scale = Math.min(1, 900 / video.videoWidth);
  const width = Math.round(video.videoWidth * scale);
  const height = Math.round(video.videoHeight * scale * 0.5);
  canvas.width = width;
  canvas.height = height;
  context.drawImage(video, 0, video.videoHeight * 0.25, video.videoWidth, video.videoHeight * 0.5, 0, 0, width, height);
  return window.EanReader.decodeImageData(context.getImageData(0, 0, width, height), { rows: 14, columns: 0 });
}

async function loop() {
  while (scanning) {
    await new Promise((resolve) => setTimeout(resolve, detector ? 120 : 160));
    if (!scanning || paused || busy || document.hidden || !collection) continue;
    let code = null;
    try {
      code = await readFrame();
    } catch {
      code = null;
    }
    if (!code) continue;
    if (detector) {
      submitCode(code, "camera");
      continue;
    }
    // com o leitor próprio, aceita só quando dois quadros seguidos leem igual
    const now = Date.now();
    if (candidate.code === code && now - candidate.at < 1200) {
      candidate = { code: null, at: 0 };
      submitCode(code, "camera");
    } else candidate = { code, at: now };
  }
}

$("#pause-button").addEventListener("click", () => {
  paused = !paused;
  $("#pause-button").textContent = paused ? "▶" : "⏸";
  $("#camera-msg").textContent = paused ? "Câmera pausada." : "Aponte a câmera para o código de barras da etiqueta.";
});

let torchOn = false;
$("#torch-button").addEventListener("click", async () => {
  const track = stream?.getVideoTracks()[0];
  if (!track) return;
  torchOn = !torchOn;
  try {
    await track.applyConstraints({ advanced: [{ torch: torchOn }] });
  } catch {
    torchOn = false;
  }
});

// Foto (funciona até sem https): lê o código da imagem tirada pela câmera.
$("#photo-input").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  event.target.value = "";
  if (!file) return;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 1400 / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const code = window.EanReader.decodeImageData(context.getImageData(0, 0, canvas.width, canvas.height), { rows: 40, columns: 20 });
    if (code) submitCode(code, "foto");
    else {
      feedback(false);
      toast("Não consegui ler o código na foto. Tente mais perto e com o código reto, ou digite.", "error");
    }
  } catch {
    toast("Não foi possível abrir a foto.", "error");
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopCamera();
  else if (!$("#scan-screen").hidden) startCamera();
});

// ---------- enviar ----------

$("#send-button").addEventListener("click", async () => {
  const pending = (collection?.items ?? []).filter((item) => item.status === "pendente").length;
  if (!pending) return;
  if (!window.confirm(`Enviar ${pending} produto(s) para a fila de impressão?`)) return;
  $("#send-button").disabled = true;
  try {
    collection = await api(`/api/coletas/${collection.id}/enviar`, { method: "POST" });
    $("#done-text").textContent = `${pending} produto(s) enviados para a fila de impressão.`;
    save();
    show("done-screen");
  } catch (error) {
    toast(error.message, "error");
    $("#send-button").disabled = false;
  }
});

// ---------- começar ----------

async function init() {
  try {
    $("#operator").value = localStorage.getItem(`${STORE_KEY}.operador`) ?? "";
  } catch {
    // sem armazenamento
  }
  const saved = load();
  if (saved?.id) {
    try {
      collection = await api(`/api/coletas/${saved.id}`);
      if (collection.status === "aberta") {
        renderCollection();
        show("scan-screen");
        return;
      }
    } catch {
      // coleta não existe mais
    }
  }
  collection = null;
  save();
  show("start-screen");
}

init();
