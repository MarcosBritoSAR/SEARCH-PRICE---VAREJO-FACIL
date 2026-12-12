// Módulo de preços alterados: monta as filas (varejo / varejo + atacado),
// controla o que já foi impresso e imprime em lote.

import { randomUUID } from "node:crypto";
import { buildLabel } from "./etiquetas.mjs";
import { describePrices, isValidSalePrice, priceVersionKey } from "./varejo-api.mjs";

export const QUEUES = {
  varejo: "Varejo",
  atacado: "Varejo + atacado",
};

const MAX_BATCH = 3000;

export function invalidPriceReason(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "Sem preço de venda cadastrado";
  if (value === 0) return "Preço de venda R$ 0,00";
  if (value < 0) return "Preço de venda negativo";
  return null;
}

function httpError(message, status, extra = {}) {
  return Object.assign(new Error(message), { status, ...extra });
}

// Uma só impressão por vez neste servidor (lote ou individual), para os
// comandos de dois envios não se misturarem na impressora.
export class PrintLock {
  constructor() {
    this.busy = null;
  }

  async run(description, fn) {
    if (this.busy) {
      throw httpError(`Já existe uma impressão em andamento (${this.busy}). Aguarde terminar.`, 409, { code: "IMPRESSAO_EM_ANDAMENTO" });
    }
    this.busy = description;
    try {
      return await fn();
    } finally {
      this.busy = null;
    }
  }
}

export class LabelBatchService {
  constructor({ api, db, labelConfig, printerConfig, sendToPrinter, storeId, lock = new PrintLock(), clock = () => new Date() }) {
    Object.assign(this, { api, db, labelConfig, printerConfig, sendToPrinter, storeId, lock, clock });
  }

  now() {
    return this.clock().toISOString();
  }

  toProduct(price, info) {
    return {
      productId: price.produtoId,
      description: info?.description ?? "",
      shortDescription: info?.shortDescription ?? "",
      unit: info?.unit ?? "",
      barcode: info?.barcode ?? null,
      ...describePrices(price),
    };
  }

  // Dados cadastrais frescos do Varejo Fácil, com o banco como reserva.
  async loadProducts(ids) {
    const [products, barcodes] = await Promise.all([this.api.fetchProducts(ids), this.api.fetchBarcodes(ids)]);
    const fresh = ids.filter((id) => products.has(id)).map((id) => {
      const p = products.get(id);
      return {
        productId: id,
        description: p.descricao ?? "",
        shortDescription: p.descricaoReduzida ?? "",
        unit: p.unidadeDeVenda ?? "",
        barcode: barcodes.get(id) ?? null,
      };
    });
    if (fresh.length) this.db.upsertProducts(fresh, this.now());
    return this.db.getProducts(ids);
  }

  recordPrices(prices) {
    this.db.recordVersions(prices.map((raw) => ({
      storeId: this.storeId, productId: raw.produtoId, version: priceVersionKey(raw), raw,
    })), this.now());
  }

  // Separa os produtos nas filas (varejo / varejo + atacado) e nos bloqueados.
  // includePrinted: os já impressos com o preço atual também ficam pendentes
  // (reimpressão), marcados com a data da impressão anterior.
  classify(prices, info, { includePrinted = false, extra = () => ({}) } = {}) {
    const ids = prices.map((price) => price.produtoId);
    const counts = this.db.versionCounts(this.storeId, ids);
    const queues = {
      varejo: { pendentes: [], impressos: [] },
      atacado: { pendentes: [], impressos: [] },
    };
    const blocked = [];
    for (const raw of prices) {
      const product = this.toProduct(raw, info.get(raw.produtoId));
      const version = priceVersionKey(raw);
      const item = {
        productId: product.productId,
        description: product.description || `Produto ${product.productId}`,
        barcode: product.barcode,
        unit: product.unit,
        retailPrice: product.retailPrice,
        offerPrice: product.offer?.price ?? null,
        wholesale: product.wholesale,
        retailChangedAt: raw.dataUltimoReajustePreco1 ?? null,
        wholesaleChangedAt: raw.dataUltimoReajustePreco2 ?? null,
        version,
        changesRecorded: counts.get(product.productId) ?? 1,
        ...extra(product.productId),
      };
      const reason = invalidPriceReason(product.retailPrice);
      if (reason) {
        blocked.push({ ...item, reason });
        continue;
      }
      const printed = this.db.activePrint(this.storeId, product.productId, version);
      const queue = queues[product.labelModel];
      if (printed && !includePrinted) queue.impressos.push({ ...item, printedAt: printed.impresso_em });
      else queue.pendentes.push(printed ? { ...item, printedAt: printed.impresso_em } : item);
    }

    const byName = (a, b) => a.description.localeCompare(b.description, "pt-BR");
    for (const queue of Object.values(queues)) {
      queue.pendentes.sort(byName);
      queue.impressos.sort(byName);
    }
    blocked.sort(byName);
    return {
      queues,
      blocked,
      totals: {
        found: prices.length,
        pending: queues.varejo.pendentes.length + queues.atacado.pendentes.length,
        printed: queues.varejo.impressos.length + queues.atacado.impressos.length,
        blocked: blocked.length,
      },
    };
  }

  // Consulta o período no Varejo Fácil, registra o histórico e separa as filas.
  async consult(from, to, { includePrinted = false } = {}) {
    const prices = await this.api.listPriceChanges(from, to);
    const ids = prices.map((price) => price.produtoId);
    const info = ids.length ? await this.loadProducts(ids) : new Map();
    this.recordPrices(prices);
    return {
      period: { from, to },
      consultedAt: this.now(),
      ...this.classify(prices, info, { includePrinted }),
    };
  }

  // ---------- impressão por seção / grupo / subgrupo ----------

  async sections() {
    const list = await this.api.listSections();
    return list
      .map((s) => ({ id: s.id, description: s.descricao ?? `Seção ${s.id}` }))
      .sort((a, b) => a.description.localeCompare(b.description, "pt-BR"));
  }

  async groups(sectionId) {
    const list = await this.api.listGroups(sectionId);
    return list
      .map((g) => ({ id: g.id, groupId: g.grupoId ?? null, description: g.descricao ?? `Grupo ${g.id}` }))
      .sort((a, b) => a.description.localeCompare(b.description, "pt-BR"));
  }

  async subgroups(sectionId, groupId) {
    const group = (await this.api.listGroups(sectionId)).find((g) => g.id === groupId);
    if (!group) throw httpError("Grupo não encontrado nesta seção.", 404);
    const list = await this.api.listSubgroups(sectionId, group);
    return list
      .map((g) => ({ id: g.id, subgroupId: g.subgrupoId ?? null, description: g.descricao ?? `Subgrupo ${g.id}` }))
      .sort((a, b) => a.description.localeCompare(b.description, "pt-BR"));
  }

  // A API tem dois códigos para grupo/subgrupo (o "por seção" e o único). Descobre
  // qual deles o cadastro do produto usa, comparando com os produtos reais.
  static pickKey(values, items, keys) {
    const present = [...new Set(values.filter((v) => v !== null && v !== undefined).map(Number))];
    for (const key of keys) {
      const known = new Set(items.map((item) => Number(item[key])));
      if (present.every((value) => known.has(value))) return key;
    }
    return keys[0];
  }

  async consultSection({ sectionId, groupId = null, subgroupId = null, includePrinted = false }) {
    if (!Number.isInteger(sectionId) || sectionId <= 0) throw httpError("Escolha uma seção.", 400);
    let products = await this.api.listProductsBySection(sectionId);
    let scope = { section: sectionId, group: null, subgroup: null };

    if (groupId !== null) {
      const groups = await this.api.listGroups(sectionId);
      const group = groups.find((g) => g.id === groupId);
      if (!group) throw httpError("Grupo não encontrado nesta seção.", 404);
      const key = LabelBatchService.pickKey(products.map((p) => p.grupoId), groups, ["id", "grupoId"]);
      products = products.filter((p) => Number(p.grupoId) === Number(group[key]));
      scope.group = group.descricao ?? group.id;

      if (subgroupId !== null) {
        const subgroups = await this.api.listSubgroups(sectionId, group);
        const subgroup = subgroups.find((g) => g.id === subgroupId);
        if (!subgroup) throw httpError("Subgrupo não encontrado neste grupo.", 404);
        const subKey = LabelBatchService.pickKey(products.map((p) => p.subgrupoId), subgroups, ["id", "subgrupoId"]);
        products = products.filter((p) => Number(p.subgrupoId) === Number(subgroup[subKey]));
        scope.subgroup = subgroup.descricao ?? subgroup.id;
      }
    }

    const ids = products.map((p) => p.id).filter(Number.isInteger);
    // Só interessa o que tem estoque: etiqueta de produto sem estoque não faz sentido.
    const stock = ids.length ? await this.api.fetchStock(ids) : new Map();
    const inStock = ids.filter((id) => (stock.get(id) ?? 0) > 0);
    const prices = inStock.length ? await this.api.fetchStorePrices(inStock) : new Map();
    const priceList = [...prices.values()];
    const barcodes = inStock.length ? await this.api.fetchBarcodes(inStock) : new Map();
    const byId = new Map(products.map((p) => [p.id, p]));
    if (inStock.length) {
      this.db.upsertProducts(inStock.filter((id) => byId.has(id)).map((id) => ({
        productId: id,
        description: byId.get(id).descricao ?? "",
        shortDescription: byId.get(id).descricaoReduzida ?? "",
        unit: byId.get(id).unidadeDeVenda ?? "",
        barcode: barcodes.get(id) ?? null,
      })), this.now());
      this.recordPrices(priceList);
    }
    const info = this.db.getProducts(inStock);
    const result = this.classify(priceList, info, {
      includePrinted,
      extra: (id) => ({ stock: stock.get(id) ?? 0 }),
    });
    return {
      scope,
      consultedAt: this.now(),
      ...result,
      totals: {
        ...result.totals,
        inSection: ids.length,
        noStock: ids.length - inStock.length,
        noPrice: inStock.length - priceList.length,
      },
    };
  }

  // ---------- escaneamento pelo celular ----------

  startCollection(operator) {
    const name = String(operator ?? "").trim().slice(0, 40);
    if (!name) throw httpError("Informe o nome de quem está escaneando.", 400);
    const id = this.db.createCollection(name, this.now());
    return this.collectionDetail(id);
  }

  openCollection(id) {
    const collection = this.db.getCollection(id);
    if (!collection) throw httpError("Coleta não encontrada.", 404);
    return collection;
  }

  collectionDetail(id) {
    const collection = this.openCollection(id);
    return {
      id: collection.id,
      operator: collection.operador,
      status: collection.status,
      createdAt: collection.criada_em,
      submittedAt: collection.enviada_em,
      items: this.db.collectionItems(id).map((row) => ({
        id: row.id,
        barcode: row.ean,
        productId: row.produto_id,
        description: row.descricao,
        reads: row.leituras,
        status: row.status,
        readAt: row.lido_em,
      })),
    };
  }

  // Cada leitura vai direto para o servidor (a coleta aparece ao vivo no computador
  // e não se perde se o celular desligar). Devolve o produto e os preços na hora.
  async scan(collectionId, code) {
    const collection = this.openCollection(collectionId);
    if (collection.status !== "aberta") throw httpError("Esta coleta já foi enviada. Comece uma nova.", 409);
    const ean = String(code ?? "").replace(/\D/g, "");
    if (ean.length < 8 || ean.length > 14) throw httpError("Código de barras inválido.", 400);

    let product = null;
    try {
      product = await this.api.lookup(ean);
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    const now = this.now();
    if (!product) {
      const row = this.db.addCollectionItem(collectionId, { ean, productId: null, description: null }, now);
      return { found: false, item: { id: row.id, barcode: ean, reads: row.leituras, status: row.status } };
    }

    if (product.rawPrice) this.recordPrices([product.rawPrice]);
    this.db.upsertProducts([{
      productId: product.productId,
      description: product.description,
      shortDescription: product.shortDescription,
      unit: product.unit,
      barcode: ean,
    }], now);
    const row = this.db.addCollectionItem(collectionId, {
      ean, productId: product.productId, description: product.description,
    }, now);
    const printed = product.priceVersion
      ? this.db.activePrint(this.storeId, product.productId, product.priceVersion)
      : null;
    return {
      found: true,
      item: { id: row.id, barcode: ean, reads: row.leituras, status: row.status },
      product: {
        productId: product.productId,
        description: product.description,
        unit: product.unit,
        retailPrice: product.retailPrice,
        offerPrice: product.offer?.price ?? null,
        wholesale: product.wholesale,
        labelModel: product.labelModel,
        invalidPrice: invalidPriceReason(product.retailPrice),
        printedAt: printed?.impresso_em ?? null,
      },
    };
  }

  removeScan(collectionId, itemId) {
    const collection = this.openCollection(collectionId);
    if (collection.status !== "aberta") throw httpError("Esta coleta já foi enviada.", 409);
    if (!this.db.removeCollectionItem(collectionId, itemId, this.now())) throw httpError("Item não encontrado.", 404);
    return this.collectionDetail(collectionId);
  }

  submitCollection(collectionId) {
    this.openCollection(collectionId);
    this.db.submitCollection(collectionId, this.now());
    return this.collectionDetail(collectionId);
  }

  collections() {
    return this.db.recentCollections().map((row) => ({
      id: row.id,
      operator: row.operador,
      status: row.status,
      createdAt: row.criada_em,
      updatedAt: row.atualizada_em,
      submittedAt: row.enviada_em,
      items: Number(row.itens ?? 0),
      pending: Number(row.pendentes ?? 0),
      printed: Number(row.impressos ?? 0),
      notFound: Number(row.nao_encontrados ?? 0),
    }));
  }

  // Fila do escaneamento: produtos lidos nas coletas enviadas, com preço atual.
  // Quem escaneou quer a etiqueta, então os já impressos também entram (marcados).
  async scanQueue() {
    const pending = this.db.pendingScanProducts();
    const ids = pending.map((row) => row.produto_id);
    const prices = ids.length ? await this.api.fetchStorePrices(ids) : new Map();
    const info = this.db.getProducts(ids);
    const meta = new Map(pending.map((row) => [row.produto_id, row]));
    const priceList = [...prices.values()];
    if (priceList.length) this.recordPrices(priceList);
    const result = this.classify(priceList, info, {
      includePrinted: true,
      extra: (id) => ({ scannedAt: meta.get(id)?.lido_em, reads: Number(meta.get(id)?.leituras ?? 1), operators: meta.get(id)?.operadores ?? "" }),
    });
    return {
      consultedAt: this.now(),
      collections: this.collections(),
      ...result,
      totals: { ...result.totals, noPrice: ids.length - priceList.length },
    };
  }

  discardScans(productId = null) {
    return { discarded: this.db.discardPendingScans(this.now(), productId) };
  }

  // Imprime os produtos pendentes de uma fila. Os preços são consultados de
  // novo no Varejo Fácil na hora: a etiqueta sai com o preço vigente.
  async printQueue({ queue, productIds, requestId, force = false, source = "alteracoes" }) {
    if (!Object.hasOwn(QUEUES, queue)) throw httpError("Fila inválida.", 400);
    if (typeof requestId !== "string" || !/^[\w-]{8,80}$/.test(requestId)) {
      throw httpError("Identificador do pedido de impressão inválido.", 400);
    }
    const ids = [...new Set(Array.isArray(productIds) ? productIds : [])];
    if (!ids.length || ids.some((id) => !Number.isInteger(id) || id <= 0)) {
      throw httpError("Nenhum produto pendente informado para imprimir.", 400);
    }
    if (!["alteracoes", "secao", "coleta"].includes(source)) throw httpError("Origem da impressão inválida.", 400);
    if (ids.length > MAX_BATCH) throw httpError(`No máximo ${MAX_BATCH} etiquetas por lote.`, 413);

    // Mesmo pedido repetido (clique duplo, recarregar): devolve o resultado do
    // primeiro, sem imprimir de novo.
    const previous = this.db.findJobByRequest(requestId);
    if (previous) return this.describeExistingJob(previous);

    return this.lock.run(`lote ${QUEUES[queue].toLowerCase()}`, async () => {
      const again = this.db.findJobByRequest(requestId);
      if (again) return this.describeExistingJob(again);

      const prices = await this.api.fetchStorePrices(ids);
      const info = this.db.getProducts(ids);
      const missingInfo = ids.filter((id) => !info.has(id) && prices.has(id));
      if (missingInfo.length) {
        for (const [id, product] of await this.loadProducts(missingInfo)) info.set(id, product);
      }
      this.db.recordVersions([...prices.values()].map((raw) => ({
        storeId: this.storeId, productId: raw.produtoId, version: priceVersionKey(raw), raw,
      })), this.now());

      const toPrint = [];
      const skipped = [];
      for (const id of ids) {
        const raw = prices.get(id);
        const name = info.get(id)?.description || `Produto ${id}`;
        if (!raw) {
          skipped.push({ productId: id, description: name, reason: "Sem preço cadastrado para a loja" });
          continue;
        }
        const product = this.toProduct(raw, info.get(id));
        const invalid = invalidPriceReason(product.retailPrice);
        if (invalid) {
          skipped.push({ productId: id, description: name, reason: `${invalid} — bloqueado` });
          continue;
        }
        if (product.labelModel !== queue) {
          skipped.push({ productId: id, description: name, reason: `Mudou para a fila ${QUEUES[product.labelModel]}` });
          continue;
        }
        const version = priceVersionKey(raw);
        if (!force && this.db.activePrint(this.storeId, id, version)) {
          skipped.push({ productId: id, description: name, reason: "Já impresso com este preço" });
          continue;
        }
        toPrint.push({ product, version });
      }

      if (!toPrint.length) {
        return { printed: 0, items: [], skipped, message: "Nenhuma etiqueta pendente para imprimir nesta fila." };
      }

      const printedAt = this.clock();
      const labels = toPrint.map(({ product, version }) => {
        const label = buildLabel(product, this.labelConfig, { printedAt }); // bloqueia preço inválido
        if (label.model !== queue) throw httpError("Modelo de etiqueta não corresponde à fila.", 500);
        return {
          commands: label.commands,
          productId: product.productId,
          description: product.description,
          version,
          model: label.model,
          retailPrice: product.retailPrice,
          offerPrice: product.offer?.price ?? null,
          wholesalePrice: product.wholesale?.price ?? null,
          minQuantity: product.wholesale?.minQuantity ?? null,
        };
      });

      const jobId = this.db.createJob({ requestId, origin: source, queue, quantity: labels.length }, this.now());
      try {
        await this.sendToPrinter(this.printerConfig, labels.map((label) => label.commands).join(""));
      } catch (error) {
        this.db.failJob(jobId, error.message, this.now());
        throw error;
      }
      const result = {
        jobId,
        printed: labels.length,
        items: labels.map(({ productId, description }) => ({ productId, description })),
        skipped,
      };
      this.db.completeJob(jobId, this.storeId, labels, result, this.now());
      if (source === "coleta") this.db.markScanItemsPrinted(labels.map((label) => label.productId), jobId, this.now());
      return result;
    });
  }

  describeExistingJob(job) {
    if (job.status === "concluido") return { ...JSON.parse(job.resultado), repeated: true };
    if (job.status === "enviando") {
      throw httpError("Esse pedido de impressão ainda está sendo enviado.", 409, { code: "IMPRESSAO_EM_ANDAMENTO" });
    }
    throw httpError(`Esse pedido de impressão terminou com status "${job.status}". Atualize a consulta e tente de novo.`, 409);
  }

  // Impressão individual (tela de consulta). Também entra na fila de controle,
  // para o lote não imprimir de novo a mesma etiqueta.
  async printSingle(product, { copies = 1 } = {}) {
    return this.lock.run("etiqueta individual", async () => {
      const label = buildLabel(product, this.labelConfig, { copies }); // bloqueia preço inválido
      const raw = product.rawPrice;
      const version = raw ? priceVersionKey(raw) : null;
      const jobId = this.db.createJob({ requestId: randomUUID(), origin: "individual", queue: label.model, quantity: 1 }, this.now());
      try {
        await this.sendToPrinter(this.printerConfig, label.commands);
      } catch (error) {
        this.db.failJob(jobId, error.message, this.now());
        throw error;
      }
      const now = this.now();
      if (raw) {
        this.db.upsertProducts([{
          productId: product.productId,
          description: product.description,
          shortDescription: product.shortDescription,
          unit: product.unit,
          barcode: product.normalizedBarcode?.replace(/^0(?=\d{13}$)/, "") ?? product.barcode,
        }], now);
        this.db.recordVersions([{ storeId: this.storeId, productId: product.productId, version, raw }], now);
      }
      const record = raw
        ? [{
          productId: product.productId, version, model: label.model, retailPrice: product.retailPrice,
          offerPrice: product.offer?.price ?? null, wholesalePrice: product.wholesale?.price ?? null,
          minQuantity: product.wholesale?.minQuantity ?? null,
        }]
        : [];
      this.db.completeJob(jobId, this.storeId, record, { jobId, printed: 1 }, now);
      return { label, jobId };
    });
  }

  history(productId) {
    return this.db.productHistory(this.storeId, productId).map((row) => ({
      firstSeenAt: row.primeira_vez_visto,
      lastSeenAt: row.ultima_vez_visto,
      retailPrice: row.preco_varejo,
      offerPrice: row.preco_oferta,
      wholesalePrice: row.preco_atacado,
      minQuantity: row.qtd_min_atacado,
      retailChangedAt: row.data_reajuste_varejo,
      wholesaleChangedAt: row.data_reajuste_atacado,
      lastPrintedAt: row.ultima_impressao,
    }));
  }

  printedRecords(limit = 500) {
    const { total, rows } = this.db.listPrinted(this.storeId, { limit });
    return {
      total,
      items: rows.map((row) => ({
        productId: row.produto_id,
        description: row.descricao || `Produto ${row.produto_id}`,
        barcode: row.ean,
        model: row.modelo,
        origin: row.origem,
        retailPrice: row.preco_varejo,
        offerPrice: row.preco_oferta,
        wholesalePrice: row.preco_atacado,
        minQuantity: row.qtd_min_atacado,
        printedAt: row.impresso_em,
        jobId: row.lote_id,
      })),
    };
  }

  clearControl() {
    return { cleared: this.db.clearControl(this.storeId, this.now()) };
  }
}
