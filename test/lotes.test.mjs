import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/banco.mjs";
import { labelConfigFromEnv } from "../src/etiquetas.mjs";
import { LabelBatchService } from "../src/lotes.mjs";
import { changedWithin, priceVersionKey } from "../src/varejo-api.mjs";

const price = (id, retail, extra = {}) => ({
  lojaId: 1, produtoId: id, precoVenda1: retail, precoOferta1: 0,
  precoVenda2: 0, precoOferta2: 0, quantidadeMinimaPreco2: 0,
  dataUltimoReajustePreco1: "2026-12-07", dataUltimoReajustePreco2: null, ...extra,
});

// API falsa com o mesmo contrato do VarejoApiClient (dados controlados pelo teste).
function fakeApi(prices) {
  const state = { prices: new Map(prices.map((p) => [p.produtoId, p])) };
  return {
    state,
    async listPriceChanges(from, to) {
      return [...state.prices.values()].filter((p) => changedWithin(p, from, to));
    },
    async fetchProducts(ids) {
      return new Map(ids.map((id) => [id, { id, descricao: `PRODUTO ${id}`, unidadeDeVenda: "UN" }]));
    },
    async fetchBarcodes(ids) {
      return new Map(ids.map((id) => [id, `789000000${String(id).padStart(4, "0")}`]));
    },
    async fetchStorePrices(ids) {
      return new Map(ids.filter((id) => state.prices.has(id)).map((id) => [id, state.prices.get(id)]));
    },
  };
}

function fakePrinter({ delay = 0, fail = false } = {}) {
  const jobs = [];
  return {
    jobs,
    async send(_config, data) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      if (fail) throw Object.assign(new Error("Impressora desligada"), { status: 502 });
      jobs.push(data);
    },
  };
}

async function setup(prices, printerOptions, file = ":memory:") {
  const api = fakeApi(prices);
  const db = await openDatabase(file);
  const printer = fakePrinter(printerOptions);
  const service = new LabelBatchService({
    api, db, labelConfig: labelConfigFromEnv({}), printerConfig: { mode: "arquivo", file: "x" },
    sendToPrinter: printer.send, storeId: 1,
  });
  return { api, db, printer, service };
}

const ids = (list) => list.map((item) => item.productId).sort((a, b) => a - b);
const countLabels = (data) => (data.match(/\nP1\n/g) ?? []).length;

test("separa varejo e varejo + atacado e bloqueia preço zerado/negativo", async () => {
  const { service } = await setup([
    price(1, 10),
    price(2, 12.99, { precoVenda2: 10.99, quantidadeMinimaPreco2: 6 }),
    price(3, 0),
    price(4, -5),
    price(5, null),
    price(6, 8, { dataUltimoReajustePreco1: "2026-11-01" }), // fora do período
  ]);
  const result = await service.consult("2026-12-07", "2026-12-07");
  assert.deepEqual(ids(result.queues.varejo.pendentes), [1]);
  assert.deepEqual(ids(result.queues.atacado.pendentes), [2]);
  assert.equal(result.queues.atacado.pendentes[0].wholesale.minQuantity, 6);
  assert.deepEqual(ids(result.blocked), [3, 4, 5]);
  assert.equal(result.totals.found, 5);
});

test("imprime a fila em lote, uma etiqueta por produto, com o modelo da fila", async () => {
  const { service, printer } = await setup([price(1, 10), price(7, 3.5), price(2, 12.99, { precoVenda2: 10.99, quantidadeMinimaPreco2: 6 })]);
  const result = await service.printQueue({ queue: "varejo", productIds: [1, 7], requestId: "pedido-0001" });
  assert.equal(result.printed, 2);
  assert.equal(printer.jobs.length, 1);
  assert.equal(countLabels(printer.jobs[0]), 2);
  assert.doesNotMatch(printer.jobs[0], /ATACADO/);
  const after = await service.consult("2026-12-07", "2026-12-07");
  assert.equal(after.queues.varejo.pendentes.length, 0);
  assert.deepEqual(ids(after.queues.varejo.impressos), [1, 7]);
  assert.deepEqual(ids(after.queues.atacado.pendentes), [2]);
});

test("não imprime produto de outra fila nem produto com preço zerado, mesmo se pedido", async () => {
  const { service, printer } = await setup([price(1, 10), price(3, 0), price(2, 12.99, { precoVenda2: 10.99, quantidadeMinimaPreco2: 6 })]);
  const result = await service.printQueue({ queue: "varejo", productIds: [1, 2, 3], requestId: "pedido-0002" });
  assert.equal(result.printed, 1);
  assert.deepEqual(result.skipped.map((s) => s.productId).sort(), [2, 3]);
  assert.match(result.skipped.find((s) => s.productId === 3).reason, /0,00/);
  assert.equal(countLabels(printer.jobs[0]), 1);
});

test("lote só com preço zerado não chega à impressora", async () => {
  const { service, printer } = await setup([price(3, 0)]);
  const result = await service.printQueue({ queue: "varejo", productIds: [3], requestId: "pedido-0003" });
  assert.equal(result.printed, 0);
  assert.equal(printer.jobs.length, 0);
});

test("o mesmo pedido repetido não imprime duas vezes", async () => {
  const { service, printer } = await setup([price(1, 10)]);
  const first = await service.printQueue({ queue: "varejo", productIds: [1], requestId: "pedido-0004" });
  const second = await service.printQueue({ queue: "varejo", productIds: [1], requestId: "pedido-0004" });
  assert.equal(first.printed, 1);
  assert.equal(second.repeated, true);
  assert.equal(printer.jobs.length, 1);
});

test("cliques simultâneos: só um lote é enviado", async () => {
  const { service, printer } = await setup([price(1, 10)], { delay: 50 });
  const results = await Promise.allSettled([
    service.printQueue({ queue: "varejo", productIds: [1], requestId: "pedido-0005" }),
    service.printQueue({ queue: "varejo", productIds: [1], requestId: "pedido-0006" }),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.find((r) => r.status === "rejected").reason.status, 409);
  assert.equal(printer.jobs.length, 1);
  // e um novo pedido depois disso não reimprime o que já saiu
  const later = await service.printQueue({ queue: "varejo", productIds: [1], requestId: "pedido-0007" });
  assert.equal(later.printed, 0);
  assert.equal(printer.jobs.length, 1);
});

test("produto impresso que muda de preço volta para pendente", async () => {
  const { service, api } = await setup([price(123, 10), price(456, 15)]);
  await service.printQueue({ queue: "varejo", productIds: [123, 456], requestId: "pedido-0008" });
  api.state.prices.set(123, price(123, 12, { dataUltimoReajustePreco1: "2026-12-08" }));
  const result = await service.consult("2026-12-07", "2026-12-08");
  assert.deepEqual(ids(result.queues.varejo.pendentes), [123]);
  assert.deepEqual(ids(result.queues.varejo.impressos), [456]);
  assert.equal(result.queues.varejo.pendentes[0].changesRecorded, 2);
  const history = service.history(123);
  assert.deepEqual(history.map((h) => h.retailPrice), [12, 10]);
  assert.ok(history[1].lastPrintedAt);
});

test("falha na impressora não marca nada como impresso", async () => {
  const { service } = await setup([price(1, 10)], { fail: true });
  await assert.rejects(service.printQueue({ queue: "varejo", productIds: [1], requestId: "pedido-0009" }), /desligada/);
  const result = await service.consult("2026-12-07", "2026-12-07");
  assert.deepEqual(ids(result.queues.varejo.pendentes), [1]);
  assert.equal(service.db.recentJobs(1)[0].status, "falhou");
});

test("limpar a fila de controle libera os produtos sem apagar o histórico", async () => {
  const { service } = await setup([price(1, 10)]);
  await service.printQueue({ queue: "varejo", productIds: [1], requestId: "pedido-0010" });
  assert.equal(service.printedRecords().total, 1);
  assert.deepEqual(service.clearControl(), { cleared: 1 });
  assert.equal(service.printedRecords().total, 0);
  const result = await service.consult("2026-12-07", "2026-12-07");
  assert.deepEqual(ids(result.queues.varejo.pendentes), [1]);
  assert.equal(service.history(1).length, 1);
});

test("o controle persiste no arquivo do banco (fechar e abrir de novo)", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "busca-preco-")), "banco.sqlite");
  const first = await setup([price(1, 10), price(2, 20)], {}, file);
  await first.service.printQueue({ queue: "varejo", productIds: [1], requestId: "pedido-0011" });
  first.db.close();
  const second = await setup([price(1, 10), price(2, 20)], {}, file);
  const result = await second.service.consult("2026-12-07", "2026-12-07");
  assert.deepEqual(ids(result.queues.varejo.impressos), [1]);
  assert.deepEqual(ids(result.queues.varejo.pendentes), [2]);
  second.db.close();
});

test("impressão individual entra na fila de controle", async () => {
  const { service, printer } = await setup([price(1, 10)]);
  const raw = price(1, 10);
  const product = { productId: 1, description: "X", unit: "UN", barcode: "7890000000001", retailPrice: 10, offer: null, wholesale: null };
  Object.defineProperty(product, "rawPrice", { value: raw, enumerable: false });
  await service.printSingle(product);
  assert.equal(printer.jobs.length, 1);
  const result = await service.consult("2026-12-07", "2026-12-07");
  assert.deepEqual(ids(result.queues.varejo.impressos), [1]);
});

test("impressão individual também bloqueia preço zerado", async () => {
  const { service, printer } = await setup([]);
  const product = { productId: 9, description: "NOVO", retailPrice: 0, offer: null, wholesale: null };
  await assert.rejects(service.printSingle(product), /preço de venda válido/);
  assert.equal(printer.jobs.length, 0);
});

test("a versão muda com o preço e com a data do reajuste", () => {
  assert.notEqual(priceVersionKey(price(1, 10)), priceVersionKey(price(1, 12)));
  assert.notEqual(priceVersionKey(price(1, 10)), priceVersionKey(price(1, 10, { dataUltimoReajustePreco1: "2026-12-09" })));
  assert.equal(priceVersionKey(price(1, 10)), priceVersionKey(price(1, 10)));
});
