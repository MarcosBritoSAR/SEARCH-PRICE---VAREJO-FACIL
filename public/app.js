const lookupForm = document.querySelector("#lookup-form");
const loginForm = document.querySelector("#login-form");
const loginPanel = document.querySelector("#login-panel");
const loginButton = document.querySelector("#login-button");
const lookupButton = document.querySelector("#lookup-button");
const connectionStatus = document.querySelector("#connection-status");
const loginMessage = document.querySelector("#login-message");
const lookupMessage = document.querySelector("#lookup-message");
const barcodeInput = document.querySelector("#barcode");
const result = document.querySelector("#result");
const emptyState = document.querySelector("#empty-state");
const printButton = document.querySelector("#print-button");
const printMessage = document.querySelector("#print-message");
const layoutToggle = document.querySelector("#layout-toggle");

let autoLogin = false;
let printer = null;
let currentBarcode = null;
let printMessageTimer = null;

function setMessage(element, message, kind = "", baseClass = "message") {
  element.textContent = message;
  element.className = `${baseClass} ${kind}`.trim();
}

async function postJson(path, payload) {
  const response = await window.bpFetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Falha na solicitação (${response.status}).`);
  return data;
}

// ---------- padrão de tela (14″ / 19″) ----------

function renderLayoutToggle() {
  const mode = window.buscaPrecoLayout.mode;
  layoutToggle.textContent = mode === "ampliado" ? "19″" : "14″";
  layoutToggle.title = mode === "ampliado"
    ? "Padrão ampliado (monitor de 19″). Clique para o compacto (14″)."
    : "Padrão compacto (monitor de 14″). Clique para o ampliado (19″).";
}

layoutToggle.addEventListener("click", () => {
  window.buscaPrecoLayout.set(window.buscaPrecoLayout.mode === "ampliado" ? "compacto" : "ampliado");
  renderLayoutToggle();
  if (!barcodeInput.disabled) barcodeInput.focus();
});
renderLayoutToggle();

// ---------- conexão ----------

function setConnected(connected) {
  connectionStatus.textContent = connected ? "Conectado" : "Desconectado";
  connectionStatus.classList.toggle("is-connected", connected);
  barcodeInput.disabled = !connected;
  lookupButton.disabled = !connected;
  loginPanel.hidden = connected || autoLogin;
  if (connected) barcodeInput.focus();
}

// Mantém o campo pronto para o próximo bipe do leitor.
function readyForNextScan() {
  barcodeInput.value = "";
  if (!barcodeInput.disabled) barcodeInput.focus();
}

async function checkStatus() {
  try {
    const response = await window.bpFetch("/api/status");
    const status = await response.json();
    autoLogin = status.autoLogin;
    printer = status.printer ?? null;
    setConnected(Boolean(autoLogin || status.authenticated));
  } catch {
    loginPanel.hidden = false;
  }
}

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  loginButton.disabled = true;
  setMessage(loginMessage, "Conectando...");

  try {
    await postJson("/api/login", {
      username: document.querySelector("#username").value,
      password: document.querySelector("#password").value,
    });
    document.querySelector("#password").value = "";
    setMessage(loginMessage, "");
    setConnected(true);
  } catch (error) {
    setMessage(loginMessage, error.message, "error");
  } finally {
    loginButton.disabled = false;
  }
});

// ---------- exibição do produto ----------

// "R$" pequeno + valor grande, com o mesmo formato do Varejo Fácil (2 casas).
const priceFormat = new Intl.NumberFormat("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function renderPrice(element, value) {
  const currency = document.createElement("span");
  currency.className = "currency";
  currency.textContent = "R$";
  element.replaceChildren(currency, document.createTextNode(priceFormat.format(value)));
}

function formatQuantity(value, unit) {
  const amount = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 3 }).format(value);
  return `A partir de ${amount} ${unit || "UN"}`;
}

function formatUpdatedAt(value) {
  if (!value) return "";
  // A API manda só a data (AAAA-MM-DD); lê como data local para não voltar um dia.
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const date = dateOnly ? new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3])) : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const options = dateOnly ? { dateStyle: "short" } : { dateStyle: "short", timeStyle: "short" };
  return `Último reajuste do preço de varejo: ${new Intl.DateTimeFormat("pt-BR", options).format(date)}`;
}

function showProduct(data) {
  currentBarcode = data.barcode;
  document.querySelector("#product-description").textContent = data.description || "Descrição não informada";
  document.querySelector("#result-barcode").textContent = data.barcode;
  document.querySelector("#product-code").textContent = `Código ${data.productId}`;

  renderPrice(document.querySelector("#retail-price"), data.retailPrice ?? data.salePrice);

  const wholesaleCard = document.querySelector("#wholesale-card");
  wholesaleCard.hidden = !data.wholesale;
  if (data.wholesale) {
    renderPrice(document.querySelector("#wholesale-price"), data.wholesale.price);
    document.querySelector("#wholesale-min").textContent = formatQuantity(data.wholesale.minQuantity, data.unit);
    const wholesaleOffer = document.querySelector("#wholesale-offer");
    wholesaleOffer.hidden = !data.wholesale.offerPrice;
    if (data.wholesale.offerPrice) {
      wholesaleOffer.textContent = `Oferta no atacado: R$ ${priceFormat.format(data.wholesale.offerPrice)}`;
    }
  }

  const offerCard = document.querySelector("#offer-card");
  offerCard.hidden = !data.offer;
  if (data.offer) renderPrice(document.querySelector("#offer-price"), data.offer.price);

  // Distribuição dos cartões conforme os preços existentes (r=varejo, a=atacado, o=oferta).
  document.querySelector("#price-grid").dataset.cards = `r${data.wholesale ? "a" : ""}${data.offer ? "o" : ""}`;
  document.querySelector("#updated-at").textContent = formatUpdatedAt(data.updatedAt);

  const modelName = data.label?.modelName ? data.label.modelName.toLowerCase() : "etiqueta";
  printButton.title = `Imprimir ${modelName} deste produto`;
  setPrintStatus("");
  updatePrintAvailability();

  emptyState.hidden = true;
  result.hidden = false;
}

function setPrintStatus(message, kind = "") {
  clearTimeout(printMessageTimer);
  setMessage(printMessage, message, kind, "print-status");
  if (message && kind === "success") {
    printMessageTimer = setTimeout(() => setMessage(printMessage, "", "", "print-status"), 6000);
  }
}

function updatePrintAvailability() {
  const ready = Boolean(printer?.ready);
  printButton.disabled = !ready || !currentBarcode;
  if (!ready) printButton.title = printer?.problem ?? "Impressora não configurada";
}

// ---------- impressão direta (sem prévia) ----------

let printing = false;
printButton.addEventListener("click", async () => {
  if (!currentBarcode || printing) return;
  printing = true;
  printButton.disabled = true;
  setPrintStatus("Imprimindo...");
  try {
    const data = await postJson("/api/print", { barcode: currentBarcode, copies: 1 });
    setPrintStatus(`${data.modelName} enviada`, "success");
  } catch (error) {
    setPrintStatus(error.message, "error");
  } finally {
    printing = false;
    updatePrintAvailability();
    if (!barcodeInput.disabled) barcodeInput.focus();
  }
});

// ---------- consulta ----------

lookupForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  lookupButton.disabled = true;
  setMessage(lookupMessage, "Consultando...");

  try {
    const data = await postJson("/api/lookup", { barcode: barcodeInput.value });
    showProduct(data);
    setMessage(lookupMessage, "");
  } catch (error) {
    result.hidden = true;
    emptyState.hidden = false;
    currentBarcode = null;
    setMessage(lookupMessage, error.message, "error");
    if (!autoLogin && (error.message.includes("Conecte-se") || error.message.includes("recusou a autenticação"))) {
      setConnected(false);
    }
  } finally {
    lookupButton.disabled = barcodeInput.disabled;
    readyForNextScan();
  }
});

// Clicar em qualquer lugar da tela devolve o foco ao campo do código.
document.addEventListener("click", (event) => {
  if (!event.target.closest("input, button, a") && !barcodeInput.disabled) barcodeInput.focus();
});

checkStatus();

window.addEventListener("pagehide", () => {
  if (autoLogin) return;
  navigator.sendBeacon("/api/logout", new Blob([], { type: "application/json" }));
});
