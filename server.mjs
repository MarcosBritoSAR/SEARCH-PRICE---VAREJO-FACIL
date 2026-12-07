import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { VarejoApiClient } from "./src/varejo-api.mjs";
import { buildLabel, labelConfigFromEnv } from "./src/etiquetas.mjs";
import { describePrinter, printerConfigFromEnv, printerProblem, sendToPrinter } from "./src/impressora.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));

// Lê o arquivo .env desta pasta, se existir (Node 20.12+).
try {
  process.loadEnvFile?.(join(root, ".env"));
} catch (error) {
  if (error.code !== "ENOENT") console.warn("Não foi possível ler o arquivo .env:", error.message);
}
const publicDir = join(root, "public");
const port = Number(process.env.PORT ?? 4173);
const apiBaseUrl = process.env.VAREJO_API_BASE_URL
  ?? "https://supermercadocarnaubais.varejofacil.com/api";
const storeId = Number(process.env.VAREJO_STORE_ID ?? 1);
const api = new VarejoApiClient({ apiBaseUrl, storeId });
// Modo terminal de consulta: com usuário e senha no .env, o servidor conecta
// sozinho e reconecta quando a sessão expira — ninguém precisa fazer login na tela.
api.setCredentials(process.env.VAREJO_USERNAME, process.env.VAREJO_PASSWORD);
const labelConfig = labelConfigFromEnv();
const printerConfig = printerConfigFromEnv();
const printerInfo = {
  ready: !printerProblem(printerConfig),
  description: describePrinter(printerConfig),
  problem: printerProblem(printerConfig),
  language: labelConfig.language,
  size: `${labelConfig.widthMm} x ${labelConfig.heightMm} mm`,
};

function withLabelPreview(product) {
  const label = buildLabel(product, labelConfig);
  return { ...product, label: { model: label.model, modelName: label.modelName, svg: label.svg } };
}

const allowedOrigins = new Set([
  `http://127.0.0.1:${port}`,
  `http://localhost:${port}`,
]);

function sendJson(response, status, data) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(data));
}

async function readJson(request) {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 8_192) {
      throw Object.assign(new Error("A requisição excedeu o tamanho permitido."), { status: 413 });
    }
  }

  try {
    return JSON.parse(body);
  } catch {
    throw Object.assign(new Error("Requisição JSON inválida."), { status: 400 });
  }
}

async function serveStatic(pathname, response) {
  const requestedPath = pathname === "/" ? "/index.html" : pathname;
  const filePath = resolve(publicDir, `.${requestedPath}`);
  const relativePath = relative(publicDir, filePath);
  if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    sendJson(response, 404, { error: "Arquivo não encontrado." });
    return;
  }

  try {
    const info = await stat(filePath);
    if (!info.isFile()) {
      sendJson(response, 404, { error: "Arquivo não encontrado." });
      return;
    }
  } catch {
    sendJson(response, 404, { error: "Arquivo não encontrado." });
    return;
  }

  const contentTypes = {
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
  };
  response.writeHead(200, {
    "content-type": contentTypes[extname(filePath)] ?? "application/octet-stream",
    "cache-control": "no-store",
    "content-security-policy": "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
  });
  createReadStream(filePath).pipe(response);
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);

  try {
    const origin = request.headers.origin;
    if (request.method === "POST" && origin && !allowedOrigins.has(origin)) {
      sendJson(response, 403, { error: "Origem da solicitação não permitida." });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/login") {
      const { username, password } = await readJson(request);
      if (typeof username !== "string" || typeof password !== "string" || !username.trim() || !password) {
        sendJson(response, 400, { error: "Informe usuário e senha da API." });
        return;
      }

      await api.login(username.trim(), password);
      sendJson(response, 200, { authenticated: true });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/status") {
      sendJson(response, 200, {
        authenticated: api.isAuthenticated,
        autoLogin: api.hasStoredCredentials,
        printer: printerInfo,
      });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/logout") {
      if (!api.hasStoredCredentials) api.logout();
      sendJson(response, 200, { authenticated: false });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/lookup") {
      const { barcode } = await readJson(request);
      sendJson(response, 200, withLabelPreview(await api.lookup(barcode)));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/print") {
      const { barcode, copies } = await readJson(request);
      if (!printerInfo.ready) {
        sendJson(response, 503, { error: printerInfo.problem });
        return;
      }
      // Consulta de novo no Varejo Fácil na hora de imprimir: a etiqueta sai
      // sempre com o preço vigente, nunca com um valor guardado na tela.
      const product = await api.lookup(barcode);
      const label = buildLabel(product, labelConfig, { copies });
      await sendToPrinter(printerConfig, label.commands);
      sendJson(response, 200, {
        printed: true,
        model: label.model,
        modelName: label.modelName,
        copies: Math.min(99, Math.max(1, Math.trunc(Number(copies) || 1))),
        printer: printerInfo.description,
      });
      return;
    }

    if (request.method !== "GET") {
      sendJson(response, 405, { error: "Método não permitido." });
      return;
    }

    await serveStatic(decodeURIComponent(url.pathname), response);
  } catch (error) {
    const status = Number.isInteger(error.status) ? error.status : 502;
    sendJson(response, status, { error: error.message || "Falha na consulta ao Varejo Fácil." });
  }
});

server.listen(port, "127.0.0.1", async () => {
  console.log(`Consulta local disponível em http://127.0.0.1:${port}`);
  console.log(printerInfo.ready
    ? `Etiquetas: ${printerInfo.description} · ${printerInfo.language} · ${printerInfo.size}`
    : `Etiquetas: ${printerInfo.problem}`);
  if (api.hasStoredCredentials) {
    try {
      await api.login();
      console.log("Conectado automaticamente ao Varejo Fácil.");
    } catch (error) {
      console.warn(`Login automático falhou: ${error.message} (nova tentativa na próxima consulta).`);
    }
  }
});
