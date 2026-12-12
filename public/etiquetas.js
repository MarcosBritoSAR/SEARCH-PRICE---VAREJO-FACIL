// Módulo de etiquetas: preços alterados, impressão em lote por seção,
// escaneamento pelo celular (ao vivo) e fila de controle.

const $ = (selector, scope = document) => scope.querySelector(selector);
const money = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const qty = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 3 });
const dateTime = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" });
const timeOnly = new Intl.DateTimeFormat("pt-BR", { hour: "2-digit", minute: "2-digit" });

let printerReady = false;

// ---------- utilitários ----------

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key === "checked") node.checked = Boolean(value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

const isoLocal = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

function formatDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value ?? "");
  return m ? `${m[3]}/${m[2]}/${m[1]}` : "—";
}

function formatDateTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : dateTime.format(date);
}

const formatMoney = (value) => (typeof value === "number" ? money.format(value) : "—");

function setStatus(element, message, kind = "") {
  element.textContent = message;
  element.className = `${element.className.split(" ")[0]} ${kind}`.trim();
}

async function api(path, options = {}) {
  const response = await window.bpFetch(path, {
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

const newRequestId = () => (crypto.randomUUID ? crypto.randomUUID() : `p-${Date.now()}-${Math.random().toString(16).slice(2)}`);

// Confirmação explícita (nada é limpo ou descartado sem clicar em Confirmar).
function confirmDialog({ title, text, hint = "", ok = "Confirmar" }) {
  return new Promise((resolve) => {
    $("#confirm-title").textContent = title;
    $("#confirm-text").textContent = text;
    $("#confirm-hint").textContent = hint;
    $("#confirm-ok").textContent = ok;
    $("#confirm-modal").hidden = false;
    $("#confirm-cancel").focus();
    const finish = (value) => {
      $("#confirm-modal").hidden = true;
      $("#confirm-ok").onclick = null;
      $("#confirm-cancel").onclick = null;
      resolve(value);
    };
    $("#confirm-ok").onclick = () => finish(true);
    $("#confirm-cancel").onclick = () => finish(false);
  });
}

// ---------- quadro de filas (reaproveitado pelas três origens) ----------

const EXTRA = {
  alteracoes: { head: "Reajuste", cell: (item) => formatDate([item.retailChangedAt, item.wholesaleChangedAt].filter(Boolean).sort().at(-1)) },
  secao: { head: "Estoque", cell: (item) => qty.format(item.stock ?? 0) },
  coleta: { head: "Lido por", cell: (item) => `${item.operators || "—"}${item.scannedAt ? ` · ${timeOnly.format(new Date(item.scannedAt))}` : ""}` },
};

function createBoard(container, { source, isReprint = () => false, onPrinted, onDiscard }) {
  container.replaceChildren($("#board-template").content.cloneNode(true));
  const state = { result: null, selected: { varejo: new Set(), atacado: new Set() }, known: { varejo: new Set(), atacado: new Set() }, printing: false };

  for (const queue of ["varejo", "atacado"]) {
    const box = $(`[data-queue="${queue}"]`, container);
    $("[data-extra-head]", box).textContent = EXTRA[source].head;
    $("[data-select-all]", box).addEventListener("change", (event) => {
      const items = state.result?.queues[queue].pendentes ?? [];
      state.selected[queue] = new Set(event.target.checked ? items.map((item) => item.productId) : []);
      renderQueue(queue);
    });
    $("[data-print]", box).addEventListener("click", () => print(queue));
    if (source === "coleta") $("[data-printed-box]", box).hidden = true;
  }

  function infoCell(item) {
    const parts = [];
    if (item.printedAt) parts.push(el("span", { class: "tag", title: `Etiqueta já impressa em ${formatDateTime(item.printedAt)}` }, `impressa ${formatDate(item.printedAt)}`));
    if (item.reads > 1) parts.push(el("span", { class: "tag" }, `lido ${item.reads}×`));
    parts.push(el("button", {
      class: `link${item.changesRecorded > 1 ? " strong" : ""}`,
      type: "button",
      title: "Histórico de preços deste produto",
      onclick: () => showHistory(item),
    }, `${item.changesRecorded ?? 1}×`));
    if (onDiscard) {
      parts.push(el("button", { class: "link danger", type: "button", title: "Tirar este produto da fila do escaneamento", onclick: () => onDiscard(item) }, "remover"));
    }
    return el("td", { class: "num info" }, parts);
  }

  function productCell(item) {
    return el("td", {},
      el("div", { class: "name" }, item.description),
      el("div", { class: "sub" }, `${item.barcode ? `EAN ${item.barcode}` : "sem EAN"} · cód. ${item.productId}`));
  }

  function retailCell(item) {
    return el("td", { class: "num" },
      formatMoney(item.retailPrice),
      item.offerPrice ? el("div", { class: "sub offer" }, `oferta ${formatMoney(item.offerPrice)}`) : null);
  }

  function renderQueue(queue) {
    const box = $(`[data-queue="${queue}"]`, container);
    const data = state.result.queues[queue];
    const wholesale = queue === "atacado";
    const columns = wholesale ? 7 : 5;
    const selected = state.selected[queue];

    const rows = data.pendentes.map((item) => {
      const checkbox = el("input", {
        type: "checkbox",
        checked: selected.has(item.productId),
        onchange: (event) => {
          if (event.target.checked) selected.add(item.productId);
          else selected.delete(item.productId);
          renderQueue(queue);
        },
      });
      return el("tr", { class: selected.has(item.productId) ? "" : "off" },
        el("td", { class: "sel" }, checkbox),
        productCell(item),
        retailCell(item),
        wholesale ? el("td", { class: "num strong" }, formatMoney(item.wholesale?.price)) : null,
        wholesale ? el("td", { class: "nowrap" }, `a partir de ${qty.format(item.wholesale?.minQuantity ?? 0)} ${item.unit || "UN"}`) : null,
        el("td", {}, EXTRA[source].cell(item)),
        infoCell(item));
    });
    $("[data-pending]", box).replaceChildren(...(rows.length ? rows
      : [el("tr", {}, el("td", { class: "empty", colspan: columns }, "Nenhuma etiqueta pendente nesta fila."))]));

    $("[data-printed]", box).replaceChildren(...data.impressos.map((item) => el("tr", {},
      productCell(item),
      el("td", { class: "num" }, formatMoney(wholesale ? item.wholesale?.price : item.retailPrice)),
      el("td", {}, `impressa ${formatDateTime(item.printedAt)}`))));
    $("[data-printed-count]", box).textContent = data.impressos.length;

    const all = $("[data-select-all]", box);
    all.checked = data.pendentes.length > 0 && selected.size === data.pendentes.length;
    all.indeterminate = selected.size > 0 && selected.size < data.pendentes.length;
    all.disabled = !data.pendentes.length;

    const button = $("[data-print]", box);
    const count = selected.size;
    button.textContent = !data.pendentes.length ? "Nada pendente"
      : `Imprimir ${count} etiqueta${count === 1 ? "" : "s"}`;
    button.disabled = !count || state.printing || !printerReady;
    button.title = printerReady ? "" : "Impressora não configurada";
  }

  function render(result) {
    state.result = result;
    for (const queue of ["varejo", "atacado"]) {
      // Mantém a seleção do usuário entre atualizações; itens novos já vêm marcados.
      const ids = result.queues[queue].pendentes.map((item) => item.productId);
      const current = new Set(ids);
      for (const id of [...state.selected[queue]]) if (!current.has(id)) state.selected[queue].delete(id);
      for (const id of ids) if (!state.known[queue].has(id)) state.selected[queue].add(id);
      state.known[queue] = current;
      renderQueue(queue);
    }
    const blocked = $("[data-blocked]", container);
    blocked.hidden = !result.blocked.length;
    $("[data-blocked-body]", container).replaceChildren(...result.blocked.map((item) => el("tr", {},
      productCell(item), el("td", { class: "warn" }, item.reason))));
  }

  async function print(queue) {
    if (state.printing) return;
    const ids = [...state.selected[queue]];
    if (!ids.length) return;
    const box = $(`[data-queue="${queue}"]`, container);
    const line = $("[data-result]", box);
    state.printing = true;
    renderQueue("varejo");
    renderQueue("atacado");
    $("[data-print]", box).textContent = "Imprimindo...";
    setStatus(line, `Enviando ${ids.length} etiqueta(s) para a impressora...`);
    try {
      const data = await api("/api/alteracoes/imprimir", {
        method: "POST",
        body: JSON.stringify({ fila: queue, produtos: ids, pedidoId: newRequestId(), reimprimir: isReprint(), origem: source }),
      });
      const parts = [data.printed ? `${data.printed} etiqueta(s) enviada(s) para a impressora.` : (data.message ?? "Nenhuma etiqueta enviada.")];
      if (data.skipped?.length) {
        parts.push(`${data.skipped.length} não impressa(s): ${data.skipped.slice(0, 4).map((s) => `${s.description} (${s.reason})`).join("; ")}${data.skipped.length > 4 ? "…" : ""}`);
      }
      setStatus(line, parts.join(" "), data.printed ? "success" : "");
    } catch (error) {
      setStatus(line, error.message, "error");
    } finally {
      state.printing = false;
      await onPrinted?.();
    }
  }

  return { render, get printing() { return state.printing; } };
}

function renderSummary(element, entries) {
  element.hidden = false;
  element.replaceChildren(...entries.map(([value, label, kind]) => el("div", { class: kind ?? "" }, el("strong", {}, value), el("span", {}, label))));
}

// ---------- preços alterados ----------

const changesBoard = createBoard($("#changes-board"), {
  source: "alteracoes",
  isReprint: () => $("#changes-reprint").checked,
  onPrinted: () => consultChanges(),
});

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
  chip.addEventListener("click", () => { setRange(Number(chip.dataset.range)); consultChanges(); });
}
$("#period-form").addEventListener("submit", (event) => { event.preventDefault(); consultChanges(); });
$("#changes-reprint").addEventListener("change", () => consultChanges());

let consultingChanges = false;
async function consultChanges() {
  if (consultingChanges) return;
  const from = $("#date-from").value;
  const to = $("#date-to").value;
  if (!from || !to) return;
  consultingChanges = true;
  $("#refresh-button").disabled = true;
  setStatus($("#consult-status"), "Consultando o Varejo Fácil...");
  try {
    const params = new URLSearchParams({ inicio: from, fim: to });
    if ($("#changes-reprint").checked) params.set("reimprimir", "1");
    const result = await api(`/api/alteracoes?${params}`);
    changesBoard.render(result);
    renderSummary($("#changes-summary"), [
      [result.totals.found, "com preço alterado"],
      [result.totals.pending, "pendentes de impressão", "is-pending"],
      [result.totals.printed, "já impressos"],
      [result.totals.blocked, "bloqueados (preço zerado)", "is-blocked"],
    ]);
    const period = from === to ? formatDate(from) : `${formatDate(from)} a ${formatDate(to)}`;
    setStatus($("#consult-status"), `Período ${period} · consultado às ${timeOnly.format(new Date(result.consultedAt))}`);
  } catch (error) {
    setStatus($("#consult-status"), error.message, "error");
  } finally {
    consultingChanges = false;
    $("#refresh-button").disabled = false;
  }
}

// ---------- impressão em lote por seção ----------

const sectionBoard = createBoard($("#section-board"), {
  source: "secao",
  isReprint: () => $("#section-reprint").checked,
  onPrinted: () => consultSection(),
});

function fillSelect(select, items, placeholder) {
  select.replaceChildren(el("option", { value: "" }, placeholder), ...items.map((item) => el("option", { value: item.id }, item.description)));
}

let sectionsLoaded = false;
async function loadSections() {
  if (sectionsLoaded) return;
  try {
    const { items } = await api("/api/secoes");
    fillSelect($("#section-select"), items, "Escolha a seção");
    sectionsLoaded = true;
  } catch (error) {
    fillSelect($("#section-select"), [], "Não foi possível carregar");
    setStatus($("#section-status"), error.message, "error");
  }
}

$("#section-select").addEventListener("change", async () => {
  const section = $("#section-select").value;
  fillSelect($("#group-select"), [], "Todos os grupos");
  fillSelect($("#subgroup-select"), [], "Todos os subgrupos");
  $("#group-select").disabled = true;
  $("#subgroup-select").disabled = true;
  $("#section-button").disabled = !section;
  if (!section) return;
  try {
    const { items } = await api(`/api/secoes/${section}/grupos`);
    fillSelect($("#group-select"), items, "Todos os grupos");
    $("#group-select").disabled = !items.length;
  } catch (error) {
    setStatus($("#section-status"), error.message, "error");
  }
});

$("#group-select").addEventListener("change", async () => {
  const section = $("#section-select").value;
  const group = $("#group-select").value;
  fillSelect($("#subgroup-select"), [], "Todos os subgrupos");
  $("#subgroup-select").disabled = true;
  if (!group) return;
  try {
    const { items } = await api(`/api/secoes/${section}/grupos/${group}/subgrupos`);
    fillSelect($("#subgroup-select"), items, "Todos os subgrupos");
    $("#subgroup-select").disabled = !items.length;
  } catch (error) {
    setStatus($("#section-status"), error.message, "error");
  }
});

$("#section-form").addEventListener("submit", (event) => { event.preventDefault(); consultSection(); });
$("#section-reprint").addEventListener("change", () => { if (lastSectionQuery) consultSection(); });

let lastSectionQuery = null;
let consultingSection = false;
async function consultSection() {
  if (consultingSection) return;
  const section = $("#section-select").value;
  if (!section) return;
  consultingSection = true;
  $("#section-button").disabled = true;
  setStatus($("#section-status"), "Buscando produtos, estoque e preços no Varejo Fácil... (seções grandes podem levar alguns segundos)");
  try {
    const params = new URLSearchParams({ secao: section });
    if ($("#group-select").value) params.set("grupo", $("#group-select").value);
    if ($("#group-select").value && $("#subgroup-select").value) params.set("subgrupo", $("#subgroup-select").value);
    if ($("#section-reprint").checked) params.set("reimprimir", "1");
    lastSectionQuery = params.toString();
    const result = await api(`/api/lote-secao?${params}`);
    sectionBoard.render(result);
    renderSummary($("#section-summary"), [
      [result.totals.inSection, "produtos no filtro"],
      [result.totals.noStock, "sem estoque (fora)"],
      [result.totals.pending, "para imprimir", "is-pending"],
      [result.totals.printed, "já impressos"],
      [result.totals.blocked, "bloqueados (preço zerado)", "is-blocked"],
    ]);
    const scope = [$("#section-select").selectedOptions[0]?.textContent, result.scope.group, result.scope.subgroup].filter(Boolean).join(" › ");
    setStatus($("#section-status"), `${scope} · consultado às ${timeOnly.format(new Date(result.consultedAt))}`);
  } catch (error) {
    setStatus($("#section-status"), error.message, "error");
  } finally {
    consultingSection = false;
    $("#section-button").disabled = !$("#section-select").value;
  }
}

// ---------- escaneamento (ao vivo) ----------

const scanBoard = createBoard($("#scan-board"), {
  source: "coleta",
  isReprint: () => true, // quem escaneou quer a etiqueta, mesmo que já tenha saído antes
  onPrinted: () => refreshScans(),
  onDiscard: async (item) => {
    await api("/api/escaneados/descartar", { method: "POST", body: JSON.stringify({ confirmar: true, produto: item.productId }) });
    refreshScans();
  },
});

function renderCollections(list) {
  const items = list.slice(0, 12).map((c) => {
    const live = c.status === "aberta";
    return el("li", { class: live ? "live" : "" },
      el("span", { class: "who" }, c.operator),
      el("span", { class: `state ${live ? "on" : ""}` }, live ? "escaneando agora" : "enviada"),
      el("span", { class: "count" }, `${c.items} item(ns)${c.pending ? ` · ${c.pending} na fila` : ""}${c.printed ? ` · ${c.printed} impresso(s)` : ""}${c.notFound ? ` · ${c.notFound} não encontrado(s)` : ""}`),
      el("span", { class: "when" }, timeOnly.format(new Date(c.updatedAt))));
  });
  $("#collections-list").replaceChildren(...(items.length ? items : [el("li", { class: "hint" }, "Nenhuma coleta ainda.")]));
  $("#scan-badge").hidden = !list.some((c) => c.status === "aberta");
}

let refreshingScans = false;
async function refreshScans() {
  if (refreshingScans || scanBoard.printing) return;
  refreshingScans = true;
  try {
    const result = await api("/api/escaneados");
    scanBoard.render(result);
    renderCollections(result.collections);
    renderSummary($("#scan-summary"), [
      [result.totals.found, "produtos escaneados na fila"],
      [result.totals.pending, "para imprimir", "is-pending"],
      [result.totals.blocked, "bloqueados (preço zerado)", "is-blocked"],
    ]);
    setStatus($("#scan-status"), `Atualizado às ${timeOnly.format(new Date(result.consultedAt))}`);
  } catch (error) {
    setStatus($("#scan-status"), error.message, "error");
  } finally {
    refreshingScans = false;
  }
}

$("#discard-scans").addEventListener("click", async () => {
  const ok = await confirmDialog({
    title: "Descartar produtos escaneados",
    text: "Tem certeza de que deseja descartar todos os produtos escaneados que ainda não foram impressos? Eles saem da fila do escaneamento.",
    hint: "A fila de controle e o histórico de preços não são alterados.",
  });
  if (!ok) return;
  try {
    const data = await api("/api/escaneados/descartar", { method: "POST", body: JSON.stringify({ confirmar: true }) });
    setStatus($("#scan-status"), `${data.discarded} item(ns) descartado(s).`, "success");
  } catch (error) {
    setStatus($("#scan-status"), error.message, "error");
  }
  refreshScans();
});

let scanTimer = null;
function startLiveScans() {
  refreshScans();
  clearInterval(scanTimer);
  scanTimer = setInterval(() => { if (!document.hidden) refreshScans(); }, 4000);
}

// ---------- fila de controle ----------

const ORIGINS = { individual: "Consulta", alteracoes: "Preços alterados", secao: "Lote por seção", coleta: "Escaneamento", lote: "Lote" };

async function loadControl() {
  try {
    const data = await api("/api/impressoes");
    $("#control-summary").textContent = data.total
      ? `${data.total} etiqueta(s) registradas como impressas com o preço atual.${data.total > data.items.length ? ` Mostrando as ${data.items.length} mais recentes.` : ""}`
      : "Nenhum produto registrado como impresso.";
    $("#control-body").replaceChildren(...data.items.map((item) => el("tr", {},
      el("td", {}, el("div", { class: "name" }, item.description), el("div", { class: "sub" }, `${item.barcode ? `EAN ${item.barcode} · ` : ""}cód. ${item.productId}`)),
      el("td", {}, item.model === "atacado" ? "Atacado" : "Varejo"),
      el("td", { class: "num" }, formatMoney(item.retailPrice)),
      el("td", { class: "num" }, item.wholesalePrice ? `${formatMoney(item.wholesalePrice)} (${qty.format(item.minQuantity)}+)` : "—"),
      el("td", {}, formatDateTime(item.printedAt)),
      el("td", {}, `${ORIGINS[item.origin] ?? "Lote"}${item.origin === "individual" ? "" : ` · lote ${item.jobId}`}`))));
    $("#clear-button").disabled = !data.total;
  } catch (error) {
    setStatus($("#control-result"), error.message, "error");
  }
}

$("#clear-button").addEventListener("click", async () => {
  const ok = await confirmDialog({
    title: "Limpar fila de impressão",
    text: "Tem certeza de que deseja limpar o histórico de produtos impressos? Essa operação permitirá que os produtos anteriormente impressos voltem a aparecer como pendentes de impressão.",
    hint: "O histórico de alterações de preço dos produtos não é apagado.",
  });
  if (!ok) return;
  try {
    const data = await api("/api/impressoes/limpar", { method: "POST", body: JSON.stringify({ confirmar: true }) });
    setStatus($("#control-result"), `Fila de controle limpa: ${data.cleared} registro(s). Os produtos voltam a aparecer como pendentes.`, "success");
  } catch (error) {
    setStatus($("#control-result"), error.message, "error");
  }
  loadControl();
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
      el("td", {}, row.lastPrintedAt ? formatDateTime(row.lastPrintedAt) : "—"))));
  } catch (error) {
    $("#history-body").replaceChildren(el("tr", {}, el("td", { colspan: 8, class: "warn" }, error.message)));
  }
}

$("#history-close").addEventListener("click", () => { $("#history-modal").hidden = true; });
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  $("#history-modal").hidden = true;
  if (!$("#confirm-modal").hidden) $("#confirm-cancel").click();
});

// ---------- abas ----------

const opened = new Set();
function openTab(name) {
  if (!document.querySelector(`[data-tab="${name}"]`)) name = "alteracoes";
  for (const tab of document.querySelectorAll("[data-tab]")) {
    const active = tab.dataset.tab === name;
    tab.classList.toggle("is-active", active);
    tab.setAttribute("aria-selected", String(active));
    $(`#tab-${tab.dataset.tab}`).hidden = !active;
  }
  history.replaceState(null, "", `#${name}`);
  if (name === "alteracoes" && !opened.has(name)) { setRange(0); consultChanges(); }
  if (name === "secao") loadSections();
  if (name === "coletas") startLiveScans();
  else clearInterval(scanTimer);
  if (name === "controle") loadControl();
  opened.add(name);
}

for (const tab of document.querySelectorAll("[data-tab]")) {
  tab.addEventListener("click", () => openTab(tab.dataset.tab));
}

// ---------- início ----------

async function init() {
  try {
    const status = await api("/api/status");
    printerReady = Boolean(status.printer?.ready);
    const pill = $("#printer-status");
    pill.textContent = printerReady ? `Impressora: ${status.printer.description}` : (status.printer?.problem ?? "Impressora não configurada");
    pill.classList.toggle("is-error", !printerReady);

    // 127.0.0.1/localhost no celular aponta para o próprio celular: nunca mostrar.
    const local = (u) => /\/\/(127\.|localhost|\[?::1)/.test(u);
    const https = (status.network?.https ?? []).filter((u) => !local(u));
    const http = (status.network?.http ?? []).filter((u) => !local(u));
    const urls = (https.length ? https : http).map((u) => `${u}/coletor`);
    const warning = !urls.length
      ? "O Busca Preço está aberto só para este computador, então o celular não consegue acessar. Coloque HOST=0.0.0.0 no arquivo .env e reinicie o servidor (npm start)."
      : (https.length ? null : "Sem https: no celular a câmera ao vivo não abre (dá para fotografar ou digitar o código).");
    $("#scan-urls").replaceChildren(...urls.map((u) => el("li", {}, el("code", {}, u))), warning ? el("li", { class: "warn" }, warning) : null);

    if (!status.labelModule?.ready) {
      for (const id of ["#consult-status", "#section-status", "#scan-status"]) {
        setStatus($(id), status.labelModule?.problem ?? "Módulo de etiquetas indisponível.", "error");
      }
      return;
    }
    if (!status.autoLogin && !status.authenticated) {
      setStatus($("#consult-status"), "Conecte-se ao Varejo Fácil na tela do Busca Preço (ou configure usuário e senha no .env).", "error");
    }
  } catch {
    setStatus($("#consult-status"), "Servidor do Busca Preço indisponível.", "error");
    return;
  }
  openTab(location.hash.slice(1) || "alteracoes");
}

init();
