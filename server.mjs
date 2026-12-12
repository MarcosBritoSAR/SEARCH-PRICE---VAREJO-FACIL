import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { VarejoApiClient } from "./src/varejo-api.mjs";
import { buildLabel, labelConfigFromEnv, LABEL_MODELS } from "./src/etiquetas.mjs";
import { openDatabase } from "./src/banco.mjs";
import { LabelBatchService, PrintLock } from "./src/lotes.mjs";
import { AccessGuard, ensureCertificate, localAddresses } from "./src/acesso.mjs";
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
// 127.0.0.1 = só este computador. Use HOST=0.0.0.0 no .env para abrir o
// sistema (e o módulo de etiquetas) a partir de outros computadores da loja.
const host = process.env.HOST?.trim() || "127.0.0.1";
// Porta https para o celular (a câmera do navegador só funciona em https).
// Ligada automaticamente quando o sistema está aberto para a rede (HOST=0.0.0.0).
const httpsPort = Number(process.env.HTTPS_PORT ?? 4443);
const httpsEnabled = (process.env.HTTPS ?? (host === "0.0.0.0" ? "1" : "0")) !== "0";
const guard = new AccessGuard(process.env.ACESSO_PIN);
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

function withLabelModel(product) {
  return { ...product, label: { model: product.labelModel, modelName: LABEL_MODELS[product.labelModel] } };
}

// Banco de dados do módulo de etiquetas (histórico de preços e fila de controle).
const databaseFile = process.env.BANCO_ARQUIVO?.trim() || join(root, "dados", "busca-preco.sqlite");
const printLock = new PrintLock();
let labelService = null;
let labelModuleProblem = null;
try {
  const db = await openDatabase(databaseFile);
  const interrupted = db.markInterruptedJobs(new Date().toISOString());
  if (interrupted) console.warn(`${interrupted} lote(s) de impressão interrompido(s) na última execução não foram marcados como impressos.`);
  labelService = new LabelBatchService({
    api, db, labelConfig, printerConfig, sendToPrinter, storeId, lock: printLock,
  });
} catch (error) {
  labelModuleProblem = error.message;
  console.warn(`Módulo de etiquetas indisponível: ${error.message}`);
}

function requireLabelModule() {
  if (!labelService) throw Object.assign(new Error(labelModuleProblem ?? "Módulo de etiquetas indisponível."), { status: 503 });
  return labelService;
}

function requirePrinter() {
  if (!printerInfo.ready) throw Object.assign(new Error(printerInfo.problem), { status: 503 });
}

// Só aceita POST vindo das próprias páginas do sistema (mesma origem).
function sameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return true;
  return origin === `http://${request.headers.host}`
    || origin === `https://${request.headers.host}`
    || origin === `http://127.0.0.1:${port}`
    || origin === `http://localhost:${port}`;
}

let httpsActive = false;
function networkUrls() {
  const ips = localAddresses();
  return {
    http: host === "0.0.0.0" ? ips.map((ip) => `http://${ip}:${port}`) : [`http://${host}:${port}`],
    https: httpsActive ? ips.map((ip) => `https://${ip}:${httpsPort}`) : [],
  };
}

const intParam = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : NaN;
};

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
    if (body.length > 65_536) {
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
  const aliases = { "/": "/index.html", "/etiquetas": "/etiquetas.html", "/coletor": "/coletor.html" };
  const requestedPath = aliases[pathname] ?? pathname;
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

async function handleRequest(request, response) {
  const secure = Boolean(request.socket?.encrypted);
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);

  try {
    if (request.method === "POST" && !sameOrigin(request)) {
      sendJson(response, 403, { error: "Origem da solicitação não permitida." });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/acesso") {
      const { pin } = await readJson(request);
      if (!guard.check(pin)) {
        await new Promise((resolve) => setTimeout(resolve, 800)); // freia tentativas
        sendJson(response, 401, { error: "PIN incorreto.", code: "PIN" });
        return;
      }
      response.setHeader("set-cookie", guard.cookie(secure));
      sendJson(response, 200, { ok: true });
      return;
    }

    // Com PIN configurado, a API só responde a aparelhos já liberados
    // (o próprio computador do servidor é sempre liberado).
    if (url.pathname.startsWith("/api/") && url.pathname !== "/api/status" && !guard.allowed(request)) {
      sendJson(response, 401, { error: "Digite o PIN de acesso do Busca Preço.", code: "PIN" });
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
        labelModule: { ready: Boolean(labelService), problem: labelModuleProblem },
        access: { pinRequired: guard.enabled && !guard.allowed(request) },
        network: networkUrls(),
        secure,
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
      sendJson(response, 200, withLabelModel(await api.lookup(barcode)));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/print") {
      const { barcode, copies } = await readJson(request);
      requirePrinter();
      // Consulta de novo no Varejo Fácil na hora de imprimir: a etiqueta sai
      // sempre com o preço vigente, nunca com um valor guardado na tela.
      const product = await api.lookup(barcode);
      let label;
      if (labelService) {
        ({ label } = await labelService.printSingle(product, { copies }));
      } else {
        label = buildLabel(product, labelConfig, { copies });
        await printLock.run("etiqueta individual", () => sendToPrinter(printerConfig, label.commands));
      }
      sendJson(response, 200, {
        printed: true,
        model: label.model,
        modelName: label.modelName,
        copies: Math.min(99, Math.max(1, Math.trunc(Number(copies) || 1))),
        printer: printerInfo.description,
      });
      return;
    }

    // ---------- módulo de preços alterados ----------

    if (request.method === "GET" && url.pathname === "/api/alteracoes") {
      const service = requireLabelModule();
      sendJson(response, 200, await service.consult(url.searchParams.get("inicio"), url.searchParams.get("fim"), {
        includePrinted: url.searchParams.get("reimprimir") === "1",
      }));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/alteracoes/imprimir") {
      const service = requireLabelModule();
      requirePrinter();
      const { fila, produtos, pedidoId, reimprimir, origem } = await readJson(request);
      sendJson(response, 200, await service.printQueue({
        queue: fila, productIds: produtos, requestId: pedidoId, force: reimprimir === true, source: origem ?? "alteracoes",
      }));
      return;
    }

    // ---------- impressão por seção / grupo / subgrupo ----------

    if (request.method === "GET" && url.pathname === "/api/secoes") {
      sendJson(response, 200, { items: await requireLabelModule().sections() });
      return;
    }

    const groupsMatch = /^\/api\/secoes\/(\d{1,9})\/grupos$/.exec(url.pathname);
    if (request.method === "GET" && groupsMatch) {
      sendJson(response, 200, { items: await requireLabelModule().groups(Number(groupsMatch[1])) });
      return;
    }

    const subgroupsMatch = /^\/api\/secoes\/(\d{1,9})\/grupos\/(\d{1,9})\/subgrupos$/.exec(url.pathname);
    if (request.method === "GET" && subgroupsMatch) {
      sendJson(response, 200, {
        items: await requireLabelModule().subgroups(Number(subgroupsMatch[1]), Number(subgroupsMatch[2])),
      });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/lote-secao") {
      const service = requireLabelModule();
      const sectionId = intParam(url.searchParams.get("secao"));
      const groupId = intParam(url.searchParams.get("grupo"));
      const subgroupId = intParam(url.searchParams.get("subgrupo"));
      if ([sectionId, groupId, subgroupId].some(Number.isNaN) || sectionId === null) {
        sendJson(response, 400, { error: "Escolha uma seção válida." });
        return;
      }
      sendJson(response, 200, await service.consultSection({
        sectionId, groupId, subgroupId: groupId === null ? null : subgroupId,
        includePrinted: url.searchParams.get("reimprimir") === "1",
      }));
      return;
    }

    // ---------- escaneamento pelo celular ----------

    if (request.method === "POST" && url.pathname === "/api/coletas") {
      const { operador } = await readJson(request);
      sendJson(response, 200, requireLabelModule().startCollection(operador));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/coletas") {
      sendJson(response, 200, { items: requireLabelModule().collections() });
      return;
    }

    const collectionMatch = /^\/api\/coletas\/(\d{1,9})(\/leituras|\/enviar|\/itens\/(\d{1,12}))?$/.exec(url.pathname);
    if (collectionMatch) {
      const service = requireLabelModule();
      const id = Number(collectionMatch[1]);
      const action = collectionMatch[2] ?? "";
      if (request.method === "GET" && !action) {
        sendJson(response, 200, service.collectionDetail(id));
        return;
      }
      if (request.method === "POST" && action === "/leituras") {
        const { codigo } = await readJson(request);
        sendJson(response, 200, await service.scan(id, codigo));
        return;
      }
      if (request.method === "POST" && action === "/enviar") {
        sendJson(response, 200, service.submitCollection(id));
        return;
      }
      if (request.method === "DELETE" && action.startsWith("/itens/")) {
        sendJson(response, 200, service.removeScan(id, Number(collectionMatch[3])));
        return;
      }
    }

    if (request.method === "GET" && url.pathname === "/api/escaneados") {
      sendJson(response, 200, await requireLabelModule().scanQueue());
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/escaneados/descartar") {
      const { confirmar, produto } = await readJson(request);
      if (confirmar !== true) {
        sendJson(response, 400, { error: "O descarte precisa ser confirmado." });
        return;
      }
      sendJson(response, 200, requireLabelModule().discardScans(Number.isInteger(produto) ? produto : null));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/impressoes") {
      sendJson(response, 200, requireLabelModule().printedRecords());
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/impressoes/limpar") {
      const service = requireLabelModule();
      const { confirmar } = await readJson(request);
      if (confirmar !== true) {
        sendJson(response, 400, { error: "A limpeza da fila de impressão precisa ser confirmada." });
        return;
      }
      sendJson(response, 200, service.clearControl());
      return;
    }

    const historyMatch = /^\/api\/produtos\/(\d{1,12})\/historico$/.exec(url.pathname);
    if (request.method === "GET" && historyMatch) {
      sendJson(response, 200, { items: requireLabelModule().history(Number(historyMatch[1])) });
      return;
    }

    if (request.method !== "GET") {
      sendJson(response, 405, { error: "Método não permitido." });
      return;
    }

    await serveStatic(decodeURIComponent(url.pathname), response);
  } catch (error) {
    const status = Number.isInteger(error.status) ? error.status : 502;
    sendJson(response, status, { error: error.message || "Falha na consulta ao Varejo Fácil.", code: error.code });
  }
}

const server = createServer(handleRequest);

if (httpsEnabled) {
  try {
    const certificate = await ensureCertificate(join(dirname(databaseFile), "certificado"));
    createHttpsServer(certificate, handleRequest).listen(httpsPort, host, () => {
      httpsActive = true;
      console.log(`HTTPS (câmera do celular) na porta ${httpsPort}.`);
    });
  } catch (error) {
    console.warn(`HTTPS desligado: ${error.message}. No celular, a câmera ao vivo não abre; use foto ou digitação.`);
  }
}

server.listen(port, host, async () => {
  console.log(`Busca Preço disponível em http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`);
  if (host === "0.0.0.0") {
    console.log("Aberto também para a rede da loja:");
    for (const ip of localAddresses()) console.log(`  computadores: http://${ip}:${port}   celular (escaneamento): https://${ip}:${httpsPort}/coletor`);
    if (!guard.enabled) console.warn("Atenção: sem ACESSO_PIN no .env, qualquer aparelho no Wi-Fi da loja consegue imprimir e limpar a fila.");
  }
  console.log(labelService ? `Banco do módulo de etiquetas: ${databaseFile}` : `Módulo de etiquetas: ${labelModuleProblem}`);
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
