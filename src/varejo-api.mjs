export function normalizeBarcode(value) {
  const barcode = String(value ?? "").replace(/\s+/g, "");
  if (!/^\d+$/.test(barcode) || ![8, 12, 13, 14].includes(barcode.length)) {
    throw Object.assign(new Error("Digite um EAN válido com 8, 12, 13 ou 14 dígitos."), { status: 400 });
  }

  return barcode.length === 13 ? `0${barcode}` : barcode;
}

// O Varejo Fácil costuma gravar o EAN-13 com zero à esquerda (14 dígitos), mas
// cadastros antigos ou manuais podem estar sem ele. Testamos as variações.
export function barcodeCandidates(value) {
  const preferred = normalizeBarcode(value);
  const raw = String(value).replace(/\s+/g, "");
  const stripped = raw.replace(/^0+/, "");
  return [...new Set([preferred, raw, stripped, raw.padStart(14, "0")])]
    .filter((code) => code.length >= 8);
}

function getToken(payload, headerValue, fieldNames) {
  if (headerValue) return headerValue;
  for (const field of fieldNames) {
    if (typeof payload?.[field] === "string" && payload[field]) return payload[field];
  }
  for (const field of ["data", "tokens", "resultado"]) {
    const nested = payload?.[field];
    if (!nested || typeof nested !== "object") continue;
    for (const tokenField of fieldNames) {
      if (typeof nested[tokenField] === "string" && nested[tokenField]) return nested[tokenField];
    }
  }
  return null;
}

async function parseJson(response, operation) {
  const text = await response.text();
  if (!response.ok) {
    const error = new Error(
      response.status === 401
        ? "A API recusou a autenticação. Confira a conta e as permissões de leitura."
        : `A API do Varejo Fácil respondeu com HTTP ${response.status} em ${operation}.`,
    );
    error.status = response.status === 401 ? 401 : 502;
    error.apiStatus = response.status;
    throw error;
  }

  try {
    return text ? JSON.parse(text) : null;
  } catch {
    throw Object.assign(new Error(`A API retornou uma resposta inválida em ${operation}.`), { status: 502 });
  }
}

const positive = (value) => typeof value === "number" && Number.isFinite(value) && value > 0;

// Regras comerciais do Varejo Fácil (cadastro de preços por loja):
// - Varejo  = preço 1 (precoVenda1).
// - Oferta  = precoOferta1, preenchido pelo sistema enquanto há promoção ativa; 0 sem promoção.
// - Atacado = preço 2 (precoVenda2) a partir de quantidadeMinimaPreco2 unidades.
//   Só conta como atacado quando os dois estão cadastrados e o preço 2 é menor que o
//   de varejo (cadastros clonados às vezes repetem o preço 1 no preço 2).
// Os valores são repassados exatamente como vieram da API, sem arredondar.
export function describePrices(price) {
  const retailPrice = price.precoVenda1;
  const offerPrice = positive(price.precoOferta1) ? price.precoOferta1 : null;
  const hasWholesale = positive(price.precoVenda2)
    && positive(price.quantidadeMinimaPreco2)
    && price.precoVenda2 < retailPrice;
  const wholesale = hasWholesale
    ? {
      price: price.precoVenda2,
      minQuantity: price.quantidadeMinimaPreco2,
      offerPrice: positive(price.precoOferta2) ? price.precoOferta2 : null,
    }
    : null;

  return {
    retailPrice,
    offer: offerPrice === null ? null : { price: offerPrice },
    wholesale,
    labelModel: wholesale ? "atacado" : "varejo",
    // Campos antigos, mantidos por compatibilidade.
    salePrice: retailPrice,
    offerPrice: offerPrice ?? 0,
  };
}

// Preço de venda válido para etiqueta: número finito e maior que zero.
// Produto recém-cadastrado costuma aparecer com preço 0 — nunca imprimir.
export function isValidSalePrice(value) {
  return positive(value);
}

// Identifica uma "versão" do preço do produto: muda sempre que algum valor que
// vai na etiqueta muda, ou quando o Varejo Fácil registra um novo reajuste.
// Produto 123 impresso a R$ 10,00 e depois reajustado para R$ 12,00 gera outra
// versão e volta a ficar pendente.
export function priceVersionKey(price) {
  const n = (value) => (typeof value === "number" && Number.isFinite(value) ? String(value) : "-");
  return [
    `v1=${n(price.precoVenda1)}`,
    `o1=${n(price.precoOferta1)}`,
    `v2=${n(price.precoVenda2)}`,
    `q2=${n(price.quantidadeMinimaPreco2)}`,
    `o2=${n(price.precoOferta2)}`,
    `d1=${price.dataUltimoReajustePreco1 ?? "-"}`,
    `d2=${price.dataUltimoReajustePreco2 ?? "-"}`,
  ].join("|");
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function assertIsoDate(value, label) {
  if (typeof value !== "string" || !ISO_DATE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw Object.assign(new Error(`${label} inválida. Use o formato AAAA-MM-DD.`), { status: 400 });
  }
  return value;
}

// A API devolve datas como "AAAA-MM-DD" (às vezes com hora); compara só a data.
function dateOnly(value) {
  return typeof value === "string" ? value.slice(0, 10) : null;
}

export function changedWithin(price, from, to) {
  return [price.dataUltimoReajustePreco1, price.dataUltimoReajustePreco2]
    .map(dateOnly)
    .some((date) => date && date >= from && date <= to);
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function chunk(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export class VarejoApiClient {
  constructor({ apiBaseUrl, storeId, fetchImpl = fetch }) {
    const base = new URL(apiBaseUrl);
    if (base.protocol !== "https:") {
      throw new Error("A URL da API precisa usar HTTPS.");
    }
    this.apiBaseUrl = base.toString().replace(/\/+$/, "");
    this.storeId = Number(storeId);
    this.fetchImpl = fetchImpl;
    this.auth = null;
    this.credentials = null;
  }

  setCredentials(username, password) {
    this.credentials = username && password ? { username, password } : null;
  }

  get hasStoredCredentials() {
    return Boolean(this.credentials);
  }

  get isAuthenticated() {
    return Boolean(this.auth);
  }

  readAuth(response, payload, previous = null) {
    const accessToken = getToken(
      payload,
      response.headers.get("authorization"),
      ["accessToken", "acessToken", "access_token", "token"],
    );
    const refreshToken = getToken(
      payload,
      response.headers.get("x-refresh-token"),
      ["refreshToken", "refresh_token"],
    ) ?? previous?.refreshToken ?? null;
    const cookies = response.headers.getSetCookie?.()
      ?? [response.headers.get("set-cookie")].filter(Boolean);
    const cookie = cookies.map((value) => value.split(";", 1)[0]).filter(Boolean).join("; ")
      || previous?.cookie || "";
    return { accessToken, refreshToken, cookie };
  }

  async login(username = this.credentials?.username, password = this.credentials?.password) {
    if (!username || !password) {
      throw Object.assign(new Error("Conecte-se à API antes de consultar."), { status: 401 });
    }
    this.logout();
    const response = await this.fetchImpl(`${this.apiBaseUrl}/auth`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
      signal: AbortSignal.timeout(15_000),
    });

    const payload = await parseJson(response, "autenticação");
    const { accessToken, refreshToken, cookie } = this.readAuth(response, payload);

    if (!accessToken && !cookie) {
      throw Object.assign(
        new Error("Login aceito, mas a resposta da API não trouxe token nem cookie de sessão reconhecido."),
        { status: 502 },
      );
    }

    this.auth = { accessToken, refreshToken, cookie };
  }

  logout() {
    this.auth = null;
  }

  async refresh() {
    if (!this.auth?.refreshToken) return false;
    try {
      const response = await this.fetchImpl(`${this.apiBaseUrl}/auth/refresh`, {
        headers: { accept: "application/json", authorization: this.auth.refreshToken },
        signal: AbortSignal.timeout(15_000),
      });
      const payload = await parseJson(response, "renovação da sessão");
      const next = this.readAuth(response, payload, this.auth);
      if (!next.accessToken && !next.cookie) return false;
      this.auth = next;
      return true;
    } catch {
      return false;
    }
  }

  async send(path, operation) {
    const headers = { accept: "application/json" };
    if (this.auth.accessToken) headers.authorization = this.auth.accessToken;
    if (this.auth.cookie) headers.cookie = this.auth.cookie;
    const response = await this.fetchImpl(`${this.apiBaseUrl}${path}`, {
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    return parseJson(response, operation);
  }

  async request(path, operation) {
    if (!this.auth) {
      // Sem sessão: entra sozinho se houver credenciais configuradas no servidor.
      await this.login();
    }

    try {
      return await this.send(path, operation);
    } catch (error) {
      if (error.status !== 401) throw error;
      // Sessão expirada: tenta renovar o token; se não der, faz login de novo.
      if (await this.refresh()) return this.send(path, operation);
      this.logout();
      if (!this.credentials) throw error;
      await this.login();
      return this.send(path, operation);
    }
  }

  // Percorre todas as páginas de um endpoint de lista do Varejo Fácil.
  async listAll(path, q, operation, { pageSize = 200, maxItems = 50_000 } = {}) {
    const items = [];
    for (let start = 0; ; start += pageSize) {
      const params = new URLSearchParams({ start: String(start), count: String(pageSize) });
      if (q) params.set("q", q);
      const page = await this.request(`${path}?${params}`, operation);
      const pageItems = Array.isArray(page) ? page : (page?.items ?? []);
      items.push(...pageItems);
      const total = Number(page?.total);
      if (!pageItems.length || pageItems.length < pageSize || (Number.isFinite(total) && items.length >= total)) break;
      if (items.length >= maxItems) {
        throw Object.assign(new Error("A consulta retornou registros demais. Reduza o período."), { status: 413 });
      }
    }
    return items;
  }

  // Preços da loja cujo último reajuste do preço 1 (varejo) ou do preço 2
  // (atacado) caiu dentro do período. É o histórico de reajustes que o
  // Varejo Fácil mantém no cadastro de preços.
  async listPriceChanges(from, to) {
    assertIsoDate(from, "Data inicial");
    assertIsoDate(to, "Data final");
    if (from > to) throw Object.assign(new Error("A data inicial é maior que a data final."), { status: 400 });

    const range = (field) => `${field}=ge=${from};${field}=le=${to}`;
    const store = `lojaId==${this.storeId}`;
    let items;
    try {
      items = await this.listAll(
        "/v1/produto/precos",
        `${store};(${range("dataUltimoReajustePreco1")},${range("dataUltimoReajustePreco2")})`,
        "consulta de preços alterados",
      );
    } catch (error) {
      if (error.apiStatus !== 400) throw error;
      // Se a API não aceitar o "OU" entre os dois campos, consulta um por vez.
      const [first, second] = await Promise.all([
        this.listAll("/v1/produto/precos", `${store};${range("dataUltimoReajustePreco1")}`, "consulta de preços alterados"),
        this.listAll("/v1/produto/precos", `${store};${range("dataUltimoReajustePreco2")}`, "consulta de preços alterados"),
      ]);
      items = [...first, ...second];
    }

    // Confere o filtro aqui também (loja e período) e elimina repetidos.
    const byProduct = new Map();
    for (const price of items) {
      if (Number(price.lojaId) !== this.storeId || !Number.isInteger(price.produtoId)) continue;
      if (!changedWithin(price, from, to)) continue;
      byProduct.set(price.produtoId, price);
    }
    return [...byProduct.values()];
  }

  // Busca vários registros por ID em lote (id=in=(...)); se a API recusar o
  // lote, cai para uma chamada por produto, com poucas em paralelo.
  async fetchMany(ids, { batch, single }) {
    const unique = [...new Set(ids)];
    const found = new Map();
    for (const group of chunk(unique, 50)) {
      try {
        for (const [id, value] of await batch(group)) found.set(id, value);
      } catch (error) {
        if (error.apiStatus !== 400) throw error;
        await mapLimit(group, 6, async (id) => {
          try {
            const value = await single(id);
            if (value !== undefined && value !== null) found.set(id, value);
          } catch (inner) {
            if (inner.apiStatus !== 404) throw inner;
          }
        });
      }
    }
    return found;
  }

  fetchProducts(ids) {
    return this.fetchMany(ids, {
      batch: async (group) => {
        const list = await this.listAll("/v1/produto/produtos", `id=in=(${group.join(",")})`, "dados dos produtos");
        return list.map((product) => [product.id, product]);
      },
      single: (id) => this.request(`/v1/produto/produtos/${id}`, "dados do produto"),
    });
  }

  // EAN principal de cada produto (prefere o tipo EAN; senão o primeiro código).
  fetchBarcodes(ids) {
    const pick = (codes) => (codes.find((code) => code.tipo === "EAN") ?? codes[0])?.id ?? null;
    return this.fetchMany(ids, {
      batch: async (group) => {
        const list = await this.listAll(
          "/v1/produto/codigos-auxiliares",
          `produtoId=in=(${group.join(",")})`,
          "códigos de barras",
        );
        const byProduct = new Map();
        for (const code of list) {
          if (!byProduct.has(code.produtoId)) byProduct.set(code.produtoId, []);
          byProduct.get(code.produtoId).push(code);
        }
        return [...byProduct].map(([id, codes]) => [id, pick(codes)]);
      },
      single: async (id) => {
        const list = await this.listAll("/v1/produto/codigos-auxiliares", `produtoId==${id}`, "códigos de barras");
        return pick(list);
      },
    });
  }

  // Preço atual da loja para vários produtos (usado na hora de imprimir).
  fetchStorePrices(ids) {
    const ofStore = (list) => list.filter((price) => Number(price.lojaId) === this.storeId);
    return this.fetchMany(ids, {
      batch: async (group) => {
        const list = await this.listAll(
          "/v1/produto/precos",
          `lojaId==${this.storeId};produtoId=in=(${group.join(",")})`,
          "preços atuais",
        );
        return ofStore(list).map((price) => [price.produtoId, price]);
      },
      single: async (id) => {
        const prices = await this.request(`/v1/produto/produtos/${id}/precos`, "preços do produto");
        return ofStore(Array.isArray(prices) ? prices : (prices?.items ?? []))[0] ?? null;
      },
    });
  }

  // ---------- estrutura mercadológica e estoque ----------

  listSections() {
    return this.listAll("/v1/produto/secoes", null, "seções");
  }

  listGroups(sectionId) {
    return this.listAll(`/v1/produto/secoes/${sectionId}/grupos`, null, "grupos");
  }

  // O grupo tem dois códigos na API (id por seção e grupoId); tenta os dois.
  async listSubgroups(sectionId, group) {
    const keys = [...new Set([group.id, group.grupoId].filter((key) => key !== undefined && key !== null))];
    for (const key of keys) {
      try {
        const list = await this.listAll(`/v1/produto/secoes/${sectionId}/grupos/${key}/subgrupos`, null, "subgrupos");
        if (list.length) return list;
      } catch (error) {
        if (error.apiStatus !== 404 && error.apiStatus !== 400) throw error;
      }
    }
    return [];
  }

  async listProductsBySection(sectionId) {
    const list = await this.listAll("/v1/produto/produtos", `secaoId==${sectionId}`, "produtos da seção", { pageSize: 500 });
    // Confere a seção aqui também, caso a API ignore o filtro.
    return list.filter((product) => Number(product.secaoId) === Number(sectionId));
  }

  // Saldo de estoque da loja por produto (soma todos os locais de estoque).
  async fetchStock(ids) {
    const sum = (list) => {
      const totals = new Map();
      for (const row of list) {
        if (Number(row.lojaId) !== this.storeId) continue;
        const saldo = Number(row.saldo);
        if (!Number.isFinite(saldo)) continue;
        totals.set(row.produtoId, (totals.get(row.produtoId) ?? 0) + saldo);
      }
      return totals;
    };
    const found = await this.fetchMany(ids, {
      batch: async (group) => [...sum(await this.listAll(
        "/v1/estoque/saldos",
        `lojaId==${this.storeId};produtoId=in=(${group.join(",")})`,
        "saldo de estoque",
        { pageSize: 500 },
      ))],
      single: async (id) => sum(await this.listAll(
        "/v1/estoque/saldos",
        `lojaId==${this.storeId};produtoId==${id}`,
        "saldo de estoque",
      )).get(id) ?? 0,
    });
    return new Map(ids.map((id) => [id, found.get(id) ?? 0]));
  }

  async lookup(value) {
    const candidates = barcodeCandidates(value);
    let matches = [];
    for (const code of candidates) {
      const query = new URLSearchParams({ q: `id=="${code}"`, start: "0", count: "10" });
      const result = await this.request(
        `/v1/produto/codigos-auxiliares?${query}`,
        "busca do código de barras",
      );
      matches = (result?.items ?? []).filter((item) => item.id === code);
      if (matches.length) break;
    }
    const barcode = matches[0]?.id ?? candidates[0];
    const productIds = [...new Set(matches.map((item) => item.produtoId))];

    if (!matches.length) {
      throw Object.assign(new Error("Não encontrei esse código de barras no cadastro de produtos."), { status: 404 });
    }
    if (productIds.length > 1 || !Number.isInteger(productIds[0])) {
      throw Object.assign(new Error("A API retornou mais de um cadastro para esse código; não foi possível escolher com segurança."), { status: 409 });
    }

    const productId = matches[0].produtoId;
    const [product, prices] = await Promise.all([
      this.request(`/v1/produto/produtos/${productId}`, "dados do produto"),
      this.request(`/v1/produto/produtos/${productId}/precos`, "preços do produto"),
    ]);
    const priceList = Array.isArray(prices) ? prices : prices?.items;
    const storePrices = (priceList ?? []).filter((price) => Number(price.lojaId) === this.storeId);

    if (!storePrices.length) {
      throw Object.assign(new Error("O produto foi encontrado, mas não há preço cadastrado para a loja configurada."), { status: 404 });
    }
    if (storePrices.length > 1) {
      throw Object.assign(new Error("A API retornou preços duplicados para a loja; confira o cadastro no Varejo Fácil."), { status: 502 });
    }

    const price = storePrices[0];
    if (typeof price.precoVenda1 !== "number") {
      throw Object.assign(new Error("A API não retornou o preço de venda esperado."), { status: 502 });
    }

    const result = {
      barcode: String(value).replace(/\s+/g, ""),
      normalizedBarcode: barcode,
      productId,
      description: product?.descricao ?? "",
      shortDescription: product?.descricaoReduzida ?? "",
      unit: product?.unidadeDeVenda ?? "",
      ...describePrices(price),
      updatedAt: price.dataUltimoReajustePreco1 ?? null,
      storeId: price.lojaId,
      priceVersion: priceVersionKey(price),
    };
    // Registro bruto do preço, só para uso interno do servidor (histórico).
    // Não vai para a tela: tem custo e margem.
    Object.defineProperty(result, "rawPrice", { value: price, enumerable: false });
    return result;
  }
}
