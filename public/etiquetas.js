// Módulo de preços alterados: consulta por período, filas de impressão,
// fila de controle (já impressos) e histórico de preços por produto.

const $ = (selector) => document.querySelector(selector);
const money = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const qty = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 3 });
const dateTime = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" });

let lastResult = null;
const printing = { varejo: false, atacado: false };

// ---------- utilitários ----------

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function isoLocal(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value ?? "");
  return m ? `${m[3]}/${m[2]}/${m[1]}` : "—";
}

function formatDateTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : dateTime.format(date);
}

function formatMoney(value) {
  return typeof value === "number" ? money.format(value) : "—";
}

function setStatus(element, message, kind = "") {
  element.textContent = message;
  element.className = `${element.className.split(" ")[0]} ${kind}`.trim();
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: options.body ? { "content-type": "application/json" } : undefined,
  });
  let data = {};
  try {
    data = await response.json();
  } catch {
    // resposta sem JSON
  }
  if (!response.ok) throw Object.assign(new Error(data.error || `Falha na solicitação (${response.status}).`), { status: response.status });
  return data;
}

function newRequestId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return `p-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

// ---------- período ----------

function setRange(days) {
  const today = new Date();
  const from = new Date(today);
  if (days === 1) {
    from.setDate(today.getDate() - 1);
    $("#date-from").value = isoLocal(from);
    $("#date-to").value = isoLocal(from);
    return;
  }
  from.setDate(today.getDate() - Math.max(0, days - 1));
  $("#date-from").value = isoLocal(from);
  $("#date-to").value = isoLocal(today);
}

for (const chip of document.querySelectorAll("[data-range]")) {
  chip.addEventListener("click", () => {
    setRange(Number(chip.dataset.range));
    consult();
  });
}

$("#period-form").addEventListener("submit", (event) => {
  event.preventDefault();
  consult();
});

// ---------- consulta ----------

function productCell(item) {
  return el("td", {},
    el("div", { class: "name" }, item.description),
    el("div", { class: "sub" }, `${item.barcode ? `EAN ${item.barcode}` : "sem EAN"} · cód. ${item.productId}`),
  );
}

function historyButton(item) {
  const label = item.changesRecorded > 1 ? `${item.changesRecorded}×` : "1×";
  return el("td", { class: "num" },
    el("button", {
      class: `link${item.changesRecorded > 1 ? " strong" : ""}`,
      type: "button",
      title: "Ver histórico de preços deste produto",
      onclick: () => showHistory(item),
    }, label));
}

function changeDate(item) {
  const dates = [item.retailChangedAt, item.wholesaleChangedAt].filter(Boolean).sort();
  return formatDate(dates.at(-1));
}

function retailCell(item) {
  return el("td", { class: "num" },
    formatMoney(item.retailPrice),
    item.offerPrice ? el("div", { class: "sub offer" }, `oferta ${formatMoney(item.offerPrice)}`) : null);
}

function renderQueue(queue, data) {
  const pendingBody = document.querySelector(`[data-pending="${queue}"]`);
  const printedBody = document.querySelector(`[data-printed="${queue}"]`);
  const isWholesale = queue === "atacado";
  const columns = isWholesale ? 6 : 4;

  pendingBody.replaceChildren(...data.pendentes.map((item) => el("tr", {},
    productCell(item),
    retailCell(item),
    isWholesale ? el("td", { class: "num strong" }, formatMoney(item.wholesale?.price)) : null,
    isWholesale ? el("td", { class: "nowrap" }, `a partir de ${qty.format(item.wholesale?.minQuantity ?? 0)} ${item.unit || "UN"}`) : null,
    el("td", {}, changeDate(item)),
    historyButton(item),
  )));
  if (!data.pendentes.length) {
    pendingBody.replaceChildren(el("tr", {}, el("td", { class: "empty", colspan: columns }, "Nenhuma etiqueta pendente nesta fila.")));
  }

  printedBody.replaceChildren(...data.impressos.map((item) => el("tr", {},
    productCell(item),
    el("td", { class: "num" }, formatMoney(isWholesale ? item.wholesale?.price : item.retailPrice)),
    isWholesale ? el("td", {}, `${qty.format(item.wholesale?.minQuantity ?? 0)} ${item.unit || "UN"}`) : null,
    el("td", {}, formatDateTime(item.printedAt)),
  )));
  document.querySelector(`[data-printed-count="${queue}"]`).textContent = data.impressos.length;

  const button = document.querySelector(`[data-print="${queue}"]`);
  const count = data.pendentes.length;
  button.textContent = count ? `Imprimir ${count} etiqueta${count > 1 ? "s" : ""}` : "Nada pendente";
  button.disabled = !count || printing[queue] || !printerReady;
}

function render(result) {
  lastResult = result;
  $("#summary").hidden = false;
  $("#sum-found").textContent = result.totals.found;
  $("#sum-pending").textContent = result.totals.pending;
  $("#sum-printed").textContent = result.totals.printed;
  $("#sum-blocked").textContent = result.totals.blocked;
  renderQueue("varejo", result.queues.varejo);
  renderQueue("atacado", result.queues.atacado);

  $("#blocked-section").hidden = !result.blocked.length;
  $("#blocked-body").replaceChildren(...result.blocked.map((item) => el("tr", {},
    productCell(item),
    el("td", { class: "warn" }, item.reason),
    el("td", {}, changeDate(item)),
  )));
}

let consulting = false;
async function consult() {
  if (consulting) return;
  const from = $("#date-from").value;
  const to = $("#date-to").value;
  if (!from || !to) return;
  consulting = true;
  $("#refresh-button").disabled = true;
  setStatus($("#consult-status"), "Consultando o Varejo Fácil...");
  try {
    const params = new URLSearchParams({ inicio: from, fim: to });
    const result = await api(`/api/alteracoes?${params}`);
    render(result);
    const period = from === to ? formatDate(from) : `${formatDate(from)} a ${formatDate(to)}`;
    setStatus($("#consult-status"), `Período ${period} · consultado às ${new Date(result.consultedAt).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}`);
  } catch (error) {
    setStatus($("#consult-status"), error.message, "error");
  } finally {
    consulting = false;
    $("#refresh-button").disabled = false;
  }
}

// ---------- impressão em lote ----------

async function printQueue(queue) {
  if (printing[queue] || !lastResult) return;
  const pending = lastResult.queues[queue].pendentes;
  if (!pending.length) return;
  const button = document.querySelector(`[data-print="${queue}"]`);
  const resultLine = document.querySelector(`[data-result="${queue}"]`);
  printing[queue] = true;
  button.disabled = true;
  button.textContent = "Imprimindo...";
  setStatus(resultLine, `Enviando ${pending.length} etiqueta(s) para a impressora...`);
  try {
    const data = await api("/api/alteracoes/imprimir", {
      method: "POST",
      body: JSON.stringify({ fila: queue, produtos: pending.map((item) => item.productId), pedidoId: newRequestId() }),
    });
    const parts = [];
    parts.push(data.printed ? `${data.printed} etiqueta(s) enviada(s) para a impressora.` : (data.message ?? "Nenhuma etiqueta enviada."));
    if (data.skipped?.length) {
      parts.push(`${data.skipped.length} não impressa(s): ${data.skipped.slice(0, 4).map((s) => `${s.description} (${s.reason})`).join("; ")}${data.skipped.length > 4 ? "…" : ""}`);
    }
    setStatus(resultLine, parts.join(" "), data.printed ? "success" : "");
  } catch (error) {
    setStatus(resultLine, error.message, "error");
  } finally {
    printing[queue] = false;
    await consult();
  }
}

for (const button of document.querySelectorAll("[data-print]")) {
  button.addEventListener("click", () => printQueue(button.dataset.print));
}

// ---------- fila de controle ----------

async function loadControl() {
  try {
    const data = await api("/api/impressoes");
    $("#control-summary").textContent = data.total
      ? `${data.total} etiqueta(s) registradas como impressas com o preço atual.${data.total > data.items.length ? ` Mostrando as ${data.items.length} mais recentes.` : ""}`
      : "Nenhum produto registrado como impresso.";
    $("#control-body").replaceChildren(...data.items.map((item) => el("tr", {},
      el("td", {}, el("div", { class: "name" }, item.description), el("div", { class: "sub" }, `${item.barcode ? `EAN ${item.barcode}` : ""} · cód. ${item.productId}`)),
      el("td", {}, item.model === "atacado" ? "Atacado" : "Varejo"),
      el("td", { class: "num" }, formatMoney(item.retailPrice)),
      el("td", { class: "num" }, item.wholesalePrice ? `${formatMoney(item.wholesalePrice)} (${qty.format(item.minQuantity)}+)` : "—"),
      el("td", {}, formatDateTime(item.printedAt)),
      el("td", {}, item.origin === "individual" ? "Consulta" : `Lote ${item.jobId}`),
    )));
    $("#clear-button").disabled = !data.total;
  } catch (error) {
    setStatus($("#control-result"), error.message, "error");
  }
}

$("#clear-button").addEventListener("click", () => {
  $("#confirm-modal").hidden = false;
  $("#confirm-cancel").focus();
});

$("#confirm-cancel").addEventListener("click", () => {
  $("#confirm-modal").hidden = true;
});

let clearing = false;
$("#confirm-ok").addEventListener("click", async () => {
  if (clearing) return;
  clearing = true;
  $("#confirm-ok").disabled = true;
  try {
    const data = await api("/api/impressoes/limpar", { method: "POST", body: JSON.stringify({ confirmar: true }) });
    setStatus($("#control-result"), `Fila de controle limpa: ${data.cleared} registro(s). Os produtos do período voltam a aparecer como pendentes.`, "success");
  } catch (error) {
    setStatus($("#control-result"), error.message, "error");
  } finally {
    clearing = false;
    $("#confirm-ok").disabled = false;
    $("#confirm-modal").hidden = true;
    await loadControl();
    await consult();
  }
});

// ---------- histórico ----------

async function showHistory(item) {
  $("#history-title").textContent = `Histórico de preços · ${item.description}`;
  $("#history-body").replaceChildren(el("tr", {}, el("td", { colspan: 8 }, "Carregando...")));
  $("#history-modal").hidden = false;
  try {
    const data = await api(`/api/produtos/${item.productId}/historico`);
    $("#history-body").replaceChildren(...data.items.map((row) => el("tr", {},
      el("td", {}, formatDateTime(row.firstSeenAt)),
      el("td", { class: "num" }, formatMoney(row.retailPrice)),
      el("td", { class: "num" }, row.offerPrice ? formatMoney(row.offerPrice) : "—"),
      el("td", { class: "num" }, row.wholesalePrice ? formatMoney(row.wholesalePrice) : "—"),
      el("td", {}, row.minQuantity ? qty.format(row.minQuantity) : "—"),
      el("td", {}, formatDate(row.retailChangedAt)),
      el("td", {}, formatDate(row.wholesaleChangedAt)),
      el("td", {}, row.lastPrintedAt ? formatDateTime(row.lastPrintedAt) : "—"),
    )));
  } catch (error) {
    $("#history-body").replaceChildren(el("tr", {}, el("td", { colspan: 8, class: "warn" }, error.message)));
  }
}

$("#history-close").addEventListener("click", () => { $("#history-modal").hidden = true; });

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  $("#confirm-modal").hidden = true;
  $("#history-modal").hidden = true;
});

// ---------- abas ----------

for (const tab of document.querySelectorAll("[data-tab]")) {
  tab.addEventListener("click", () => {
    for (const other of document.querySelectorAll("[data-tab]")) {
      const active = other === tab;
      other.classList.toggle("is-active", active);
      other.setAttribute("aria-selected", String(active));
      $(`#tab-${other.dataset.tab}`).hidden = !active;
    }
    if (tab.dataset.tab === "control") loadControl();
  });
}

// ---------- início ----------

let printerReady = false;
async function init() {
  try {
    const status = await api("/api/status");
    printerReady = Boolean(status.printer?.ready);
    const pill = $("#printer-status");
    pill.textContent = printerReady ? `Impressora: ${status.printer.description}` : (status.printer?.problem ?? "Impressora não configurada");
    pill.classList.toggle("is-error", !printerReady);
    if (!status.labelModule?.ready) {
      setStatus($("#consult-status"), status.labelModule?.problem ?? "Módulo de etiquetas indisponível.", "error");
      $("#refresh-button").disabled = true;
      return;
    }
    if (!status.autoLogin && !status.authenticated) {
      setStatus($("#consult-status"), "Conecte-se ao Varejo Fácil na tela do Busca Preço (ou configure usuário e senha no .env).", "error");
    }
  } catch {
    setStatus($("#consult-status"), "Servidor do Busca Preço indisponível.", "error");
    return;
  }
  setRange(0);
  consult();
}

init();
