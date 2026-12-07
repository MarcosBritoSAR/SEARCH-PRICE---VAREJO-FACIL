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

    return {
      barcode: String(value).replace(/\s+/g, ""),
      normalizedBarcode: barcode,
      productId,
      description: product?.descricao ?? "",
      shortDescription: product?.descricaoReduzida ?? "",
      unit: product?.unidadeDeVenda ?? "",
      ...describePrices(price),
      updatedAt: price.dataUltimoReajustePreco1 ?? null,
      storeId: price.lojaId,
    };
  }
}
