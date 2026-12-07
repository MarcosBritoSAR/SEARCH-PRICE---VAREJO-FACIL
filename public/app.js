const loginForm = document.querySelector("#login-form");
const lookupForm = document.querySelector("#lookup-form");
const loginButton = document.querySelector("#login-button");
const lookupButton = document.querySelector("#lookup-button");
const connectionStatus = document.querySelector("#connection-status");
const loginMessage = document.querySelector("#login-message");
const lookupMessage = document.querySelector("#lookup-message");
const result = document.querySelector("#result");

function setMessage(element, message, kind = "") {
  element.textContent = message;
  element.className = `message ${kind}`.trim();
}

async function postJson(path, payload) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Falha na solicitação (${response.status}).`);
  return data;
}

let autoLogin = false;
const barcodeInput = document.querySelector("#barcode");

function setConnected(connected) {
  connectionStatus.textContent = connected ? "Conectado" : "Desconectado";
  connectionStatus.classList.toggle("is-connected", connected);
  barcodeInput.disabled = !connected;
  lookupButton.disabled = !connected;
  if (connected) barcodeInput.focus();
}

// Mantém o campo pronto para o próximo bipe do leitor.
function readyForNextScan() {
  barcodeInput.value = "";
  if (!barcodeInput.disabled) barcodeInput.focus();
}

async function checkStatus() {
  try {
    const response = await fetch("/api/status");
    const status = await response.json();
    autoLogin = status.autoLogin;
    printer = status.printer ?? null;
    if (autoLogin) {
      document.querySelector(".login-panel").hidden = true;
      setConnected(true);
    } else if (status.authenticated) {
      setConnected(true);
    }
  } catch {
    // Servidor indisponível: mantém a tela de login.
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
    setConnected(true);
    setMessage(loginMessage, "Conexão estabelecida. As consultas são somente leitura.", "success");
  } catch (error) {
    setMessage(loginMessage, error.message, "error");
  } finally {
    loginButton.disabled = false;
  }
});

const printButton = document.querySelector("#print-button");
const printMessage = document.querySelector("#print-message");
const copiesInput = document.querySelector("#copies");
let currentBarcode = null;
let printer = null;

// "R$" pequeno + valor grande, com o mesmo formato do Varejo Fácil (2 casas).
function renderPrice(element, value) {
  const number = new Intl.NumberFormat("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);
  const currency = document.createElement("span");
  currency.className = "currency";
  currency.textContent = "R$";
  element.replaceChildren(currency, document.createTextNode(number));
}

function formatQuantity(value, unit) {
  const amount = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 3 }).format(value);
  return `A partir de ${amount} ${unit || "UN"}`;
}

function formatUpdatedAt(value) {
  if (!value) return "Data de atualização não informada pela API";
  // A API manda só a data (AAAA-MM-DD); lê como data local para não voltar um dia.
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const date = dateOnly ? new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3])) : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const options = dateOnly ? { dateStyle: "short" } : { dateStyle: "short", timeStyle: "short" };
  return `Último reajuste do preço de varejo: ${new Intl.DateTimeFormat("pt-BR", options).format(date)}`;
}

function showProduct(data) {
  currentBarcode = data.barcode;
  document.querySelector("#product-code").textContent = `Código ${data.productId}`;
  document.querySelector("#product-description").textContent = data.description || "Descrição não informada";
  document.querySelector("#result-barcode").textContent = data.barcode;

  renderPrice(document.querySelector("#retail-price"), data.retailPrice ?? data.salePrice);

  const wholesaleCard = document.querySelector("#wholesale-card");
  wholesaleCard.hidden = !data.wholesale;
  if (data.wholesale) {
    renderPrice(document.querySelector("#wholesale-price"), data.wholesale.price);
    document.querySelector("#wholesale-min").textContent = formatQuantity(data.wholesale.minQuantity, data.unit);
    const wholesaleOffer = document.querySelector("#wholesale-offer");
    wholesaleOffer.hidden = !data.wholesale.offerPrice;
    if (data.wholesale.offerPrice) {
      wholesaleOffer.textContent = `Oferta no atacado: R$ ${new Intl.NumberFormat("pt-BR", { minimumFractionDigits: 2 }).format(data.wholesale.offerPrice)}`;
    }
  }

  const offerCard = document.querySelector("#offer-card");
  offerCard.hidden = !data.offer;
  if (data.offer) renderPrice(document.querySelector("#offer-price"), data.offer.price);

  document.querySelector("#updated-at").textContent = formatUpdatedAt(data.updatedAt);

  // Etiqueta escolhida automaticamente pelo servidor conforme a condição comercial.
  const preview = document.querySelector("#label-preview");
  preview.replaceChildren();
  if (data.label?.svg) {
    const svg = new DOMParser().parseFromString(data.label.svg, "image/svg+xml").documentElement;
    preview.append(document.importNode(svg, true));
  }
  document.querySelector("#label-model").textContent = data.label
    ? `${data.label.modelName} (selecionada automaticamente)`
    : "";
  copiesInput.value = "1";
  updatePrintAvailability();
}

function updatePrintAvailability() {
  const ready = Boolean(printer?.ready);
  printButton.disabled = !ready || !currentBarcode;
  copiesInput.disabled = !ready;
  setMessage(printMessage, ready ? `${printer.description} · ${printer.size}` : (printer?.problem ?? ""), ready ? "" : "error");
}

printButton.addEventListener("click", async () => {
  if (!currentBarcode) return;
  printButton.disabled = true;
  setMessage(printMessage, "Enviando etiqueta para a impressora...");
  try {
    const data = await postJson("/api/print", { barcode: currentBarcode, copies: Number(copiesInput.value) || 1 });
    const copiesText = data.copies > 1 ? `${data.copies} etiquetas enviadas` : "Etiqueta enviada";
    setMessage(printMessage, `${copiesText} (${data.modelName.toLowerCase()}) para ${data.printer}.`, "success");
  } catch (error) {
    setMessage(printMessage, error.message, "error");
  } finally {
    printButton.disabled = !printer?.ready;
    if (!barcodeInput.disabled) barcodeInput.focus();
  }
});

lookupForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  lookupButton.disabled = true;
  result.hidden = true;
  setMessage(lookupMessage, "Consultando o Varejo Fácil...");

  try {
    const data = await postJson("/api/lookup", {
      barcode: document.querySelector("#barcode").value,
    });
    showProduct(data);
    result.hidden = false;
    setMessage(lookupMessage, "");
  } catch (error) {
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
  if (!event.target.closest("input, button") && !barcodeInput.disabled) barcodeInput.focus();
});

checkStatus();

window.addEventListener("pagehide", () => {
  if (autoLogin) return;
  navigator.sendBeacon("/api/logout", new Blob([], { type: "application/json" }));
});
