import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { describePrices } from "../src/varejo-api.mjs";
import { buildLabel, labelConfigFromEnv } from "../src/etiquetas.mjs";
import { printerConfigFromEnv, printerProblem, sendToPrinter } from "../src/impressora.mjs";

const basePrice = {
  lojaId: 1, precoVenda1: 12.99, precoOferta1: 0,
  precoVenda2: 0, precoOferta2: 0, quantidadeMinimaPreco2: 0,
};

test("retail only: no wholesale, no offer", () => {
  const p = describePrices(basePrice);
  assert.equal(p.retailPrice, 12.99);
  assert.equal(p.wholesale, null);
  assert.equal(p.offer, null);
  assert.equal(p.labelModel, "varejo");
});

test("wholesale needs price 2 and minimum quantity, both from the registration", () => {
  const p = describePrices({ ...basePrice, precoVenda2: 10.99, quantidadeMinimaPreco2: 6 });
  assert.deepEqual(p.wholesale, { price: 10.99, minQuantity: 6, offerPrice: null });
  assert.equal(p.labelModel, "atacado");
  assert.equal(describePrices({ ...basePrice, precoVenda2: 10.99 }).wholesale, null);
  // preço 2 igual ao de varejo (cadastro clonado) não é atacado
  assert.equal(describePrices({ ...basePrice, precoVenda2: 12.99, quantidadeMinimaPreco2: 3 }).wholesale, null);
});

test("offer only appears when the system has an offer price", () => {
  assert.deepEqual(describePrices({ ...basePrice, precoOferta1: 9.99 }).offer, { price: 9.99 });
  assert.equal(describePrices({ ...basePrice, precoOferta1: 0 }).offer, null);
  assert.equal(describePrices({ ...basePrice, precoOferta1: null }).offer, null);
});

const product = (prices) => ({
  productId: 120, barcode: "7894900011517", description: "Refrigerante Coca-Cola Pet 2L",
  unit: "UN", ...describePrices({ ...basePrice, ...prices }),
});

test("selects the label model automatically", () => {
  const config = labelConfigFromEnv({});
  assert.equal(buildLabel(product({}), config).model, "varejo");
  assert.equal(buildLabel(product({ precoVenda2: 10.99, quantidadeMinimaPreco2: 6 }), config).model, "atacado");
});

test("EPL retail label carries the registered price", () => {
  const label = buildLabel(product({}), labelConfigFromEnv({}), { copies: 3, printedAt: new Date(2026, 11, 7) });
  assert.equal(label.language, "EPL");
  assert.match(label.commands, /^\nN\n/);
  assert.match(label.commands, /q480\nQ320,24/);
  assert.match(label.commands, /"12,99"/);
  assert.match(label.commands, /"REFRIGERANTE/);
  assert.match(label.commands, /P3\n$/);
});

test("EPL wholesale label shows retail, wholesale and the minimum quantity", () => {
  const label = buildLabel(
    product({ precoVenda2: 10.99, quantidadeMinimaPreco2: 6 }),
    labelConfigFromEnv({}),
  );
  assert.match(label.commands, /"R\$ 12,99"/);
  assert.match(label.commands, /"10,99"/);
  assert.match(label.commands, /A PARTIR DE 6 UN/);
  assert.match(label.commands, /\nLE\d+,\d+,\d+,\d+\n/);
});

test("ZPL output when configured", () => {
  const label = buildLabel(product({ precoOferta1: 9.49 }), labelConfigFromEnv({ ETIQUETA_LINGUAGEM: "zpl" }));
  assert.match(label.commands, /^\^XA\n\^CI28/);
  assert.match(label.commands, /\^FD9,49\^FS/);
  assert.match(label.commands, /\^FDOFERTA\^FS/);
  assert.match(label.commands, /\^PQ1\n\^XZ/);
});

test("every text element stays inside the label", () => {
  for (const language of ["EPL", "ZPL"]) {
    for (const [w, h] of [[60, 40], [40, 30], [100, 50]]) {
      const config = labelConfigFromEnv({ ETIQUETA_LINGUAGEM: language, ETIQUETA_LARGURA_MM: w, ETIQUETA_ALTURA_MM: h });
      const label = buildLabel(product({ precoVenda1: 1299.9, precoOferta1: 1149.9, precoVenda2: 1099.9, quantidadeMinimaPreco2: 12 }), config);
      for (const match of label.svg.matchAll(/<text x="(\d+)" [^>]*textLength="(\d+)"/g)) {
        assert.ok(Number(match[1]) + Number(match[2]) <= label.widthDots, `${language} ${w}x${h}: texto passou da borda`);
      }
    }
  }
});

test("printer configuration is inferred from the .env values", () => {
  assert.equal(printerConfigFromEnv({ IMPRESSORA_IP: "192.168.0.50" }).mode, "rede");
  assert.equal(printerConfigFromEnv({ IMPRESSORA_NOME: "Elgin_L42" }, "darwin").mode, "cups");
  assert.equal(printerConfigFromEnv({ IMPRESSORA_NOME: "ELGIN" }, "win32").mode, "windows");
  assert.match(printerProblem(printerConfigFromEnv({})), /não configurada/);
});

test("sends the raw commands to a network printer on port 9100", async () => {
  let received = "";
  const server = createServer((socket) => socket.on("data", (chunk) => { received += chunk; }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await sendToPrinter({ mode: "rede", host: "127.0.0.1", port }, "\nN\nP1\n");
  await new Promise((resolve) => setTimeout(resolve, 50));
  server.close();
  assert.equal(received, "\nN\nP1\n");
});
