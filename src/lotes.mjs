// Módulo de preços alterados: monta as filas (varejo / varejo + atacado),
// controla o que já foi impresso e imprime em lote.

import { randomUUID } from "node:crypto";
import { buildLabel } from "./etiquetas.mjs";
import { describePrices, isValidSalePrice, priceVersionKey } from "./varejo-api.mjs";

export const QUEUES = {
  varejo: "Varejo",
  atacado: "Varejo + atacado",
};

const MAX_BATCH = 1000;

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

  // Consulta o período no Varejo Fácil, registra o histórico e separa as filas.
  async consult(from, to) {
    const prices = await this.api.listPriceChanges(from, to);
    const ids = prices.map((price) => price.produtoId);
    const info = ids.length ? await this.loadProducts(ids) : new Map();
    const now = this.now();
    this.db.recordVersions(prices.map((raw) => ({
      storeId: this.storeId, productId: raw.produtoId, version: priceVersionKey(raw), raw,
    })), now);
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
      };
      const reason = invalidPriceReason(product.retailPrice);
      if (reason) {
        blocked.push({ ...item, reason });
        continue;
      }
      const printed = this.db.activePrint(this.storeId, product.productId, version);
      const queue = queues[product.labelModel];
      if (printed) queue.impressos.push({ ...item, printedAt: printed.impresso_em });
      else queue.pendentes.push(item);
    }

    const byName = (a, b) => a.description.localeCompare(b.description, "pt-BR");
    for (const queue of Object.values(queues)) {
      queue.pendentes.sort(byName);
      queue.impressos.sort(byName);
    }
    blocked.sort(byName);

    return {
      period: { from, to },
      consultedAt: now,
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

  // Imprime os produtos pendentes de uma fila. Os preços são consultados de
  // novo no Varejo Fácil na hora: a etiqueta sai com o preço vigente.
  async printQueue({ queue, productIds, requestId }) {
    if (!Object.hasOwn(QUEUES, queue)) throw httpError("Fila inválida.", 400);
    if (typeof requestId !== "string" || !/^[\w-]{8,80}$/.test(requestId)) {
      throw httpError("Identificador do pedido de impressão inválido.", 400);
    }
    const ids = [...new Set(Array.isArray(productIds) ? productIds : [])];
    if (!ids.length || ids.some((id) => !Number.isInteger(id) || id <= 0)) {
      throw httpError("Nenhum produto pendente informado para imprimir.", 400);
    }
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
        if (this.db.activePrint(this.storeId, id, version)) {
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

      const jobId = this.db.createJob({ requestId, origin: "lote", queue, quantity: labels.length }, this.now());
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
