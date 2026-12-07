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

function formatCurrency(value) {
  return new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(value);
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

lookupForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  lookupButton.disabled = true;
  result.hidden = true;
  setMessage(lookupMessage, "Consultando o Varejo Fácil...");

  try {
    const data = await postJson("/api/lookup", {
      barcode: document.querySelector("#barcode").value,
    });
    document.querySelector("#product-code").textContent = `Código ${data.productId}`;
    document.querySelector("#product-description").textContent = data.description || "Descrição não informada";
    document.querySelector("#result-barcode").textContent = data.barcode;
    document.querySelector("#sale-price").textContent = formatCurrency(data.salePrice);
    document.querySelector("#offer-price").textContent = data.offerPrice > 0
      ? formatCurrency(data.offerPrice)
      : "Sem oferta";
    document.querySelector("#updated-at").textContent = data.updatedAt
      ? `Última atualização: ${new Intl.DateTimeFormat("pt-BR", {
        dateStyle: "short",
        timeStyle: "short",
      }).format(new Date(data.updatedAt))}`
      : "Data de atualização não informada pela API";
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
