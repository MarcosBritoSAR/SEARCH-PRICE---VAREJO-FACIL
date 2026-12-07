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
  assert.doesNotMatch(label.commands, /\nLE/);
});

test("EPL wholesale label shows retail, wholesale and the minimum quantity", () => {
  const label = buildLabel(
    product({ precoVenda2: 10.99, quantidadeMinimaPreco2: 6 }),
    labelConfigFromEnv({}),
  );
  assert.match(label.commands, /"VAREJO"/);
  assert.match(label.commands, /"10,99"/);
  assert.match(label.commands, /"A PARTIR DE"/);
  assert.match(label.commands, /"6 UN"/);
  assert.doesNotMatch(label.commands, /\nLE/);
  const retailPrice = label.commands.split("\n").find((line) => line.endsWith('N,"12,99"'));
  const wholesalePrice = label.commands.split("\n").find((line) => line.endsWith('R,"10,99"'));
  assert.ok(retailPrice, "preço de varejo deve ser normal");
  assert.ok(wholesalePrice, "preço de atacado deve ser impresso em negativo");
  assert.deepEqual(retailPrice.match(/^A\d+,\d+,0,(\d+),(\d+),(\d+),N,/).slice(1), wholesalePrice.match(/^A\d+,\d+,0,(\d+),(\d+),(\d+),R,/).slice(1));
  const textItems = [...label.svg.matchAll(/<text x="(\d+)" y="\d+"[^>]*textLength="(\d+)"[^>]*>([^<]+)<\/text>/g)];
  const atacadoBadge = textItems.find((match) => match[3] === "ATACADO");
  const minimumLabel = textItems.find((match) => match[3] === "A PARTIR DE");
  assert.ok(atacadoBadge && minimumLabel);
  assert.ok(Number(atacadoBadge[1]) + Number(atacadoBadge[2]) <= Number(minimumLabel[1]), "faixa de quantidade não deve sobrepor o título de atacado");
});

test("ZPL output when configured", () => {
  const label = buildLabel(product({ precoOferta1: 9.49 }), labelConfigFromEnv({ ETIQUETA_LINGUAGEM: "zpl" }));
  assert.match(label.commands, /^\^XA\n\^CI28/);
  assert.match(label.commands, /\^FD9,49\^FS/);
  assert.match(label.commands, /\^FDOFERTA\^FS/);
  assert.match(label.commands, /\^GB/);
  assert.match(label.commands, /\^FR\^FD/);
  assert.match(label.commands, /\^PQ1\n\^XZ/);
});

test("every text element stays inside the label", () => {
  for (const language of ["EPL", "ZPL"]) {
    for (const [w, h] of [[60, 40], [40, 30], [100, 50], [110, 30]]) {
      const config = labelConfigFromEnv({ ETIQUETA_LINGUAGEM: language, ETIQUETA_LARGURA_MM: w, ETIQUETA_ALTURA_MM: h });
      const label = buildLabel(product({ precoVenda1: 1299.9, precoOferta1: 1149.9, precoVenda2: 1099.9, quantidadeMinimaPreco2: 12 }), config);
      const horizontalMargin = Math.round(config.dpi / 25.4 * 4);
      for (const match of label.svg.matchAll(/<text x="(\d+)" y="(\d+)" [^>]*font-size="(\d+)"[^>]*textLength="(\d+)"/g)) {
        assert.ok(Number(match[1]) >= horizontalMargin, `${language} ${w}x${h}: margem esquerda insuficiente`);
        assert.ok(Number(match[1]) + Number(match[4]) <= label.widthDots - horizontalMargin, `${language} ${w}x${h}: margem direita insuficiente`);
        assert.ok(Number(match[2]) + Number(match[3]) * 0.2 <= label.heightDots, `${language} ${w}x${h}: texto passou da borda inferior`);
      }
    }
  }
});

test("110 x 30 mm retail and wholesale labels give the main price at least a quarter of the label height", () => {
  for (const language of ["EPL", "ZPL"]) {
    for (const [sample, amounts] of [
      [product({}), ["12,99"]],
      [product({ precoVenda2: 10.99, quantidadeMinimaPreco2: 6 }), ["12,99", "10,99"]],
    ]) {
      const config = labelConfigFromEnv({
        ETIQUETA_LINGUAGEM: language,
        ETIQUETA_LARGURA_MM: 110,
        ETIQUETA_ALTURA_MM: 30,
      });
      const label = buildLabel(sample, config);
      const textElements = [...label.svg.matchAll(/<text x="\d+" y="\d+" font-family="[^"]+" font-weight="700" font-size="(\d+)"[^>]*>([^<]+)<\/text>/g)];
      const price = textElements.find((match) => match[2] === amounts[amounts.length - 1]);
      const title = textElements
        .find((match) => match[2] === "REFRIGERANTE COCA-COLA PET 2L");
      assert.ok(price, `${language}: preço principal ${amounts[amounts.length - 1]} não aparece na prévia`);
      assert.ok(Number(price[1]) >= label.heightDots * 0.25, `${language}: preço principal está pequeno`);
      assert.ok(title, `${language}: descrição do produto não aparece na prévia`);
      assert.ok(Number(title[1]) >= 24, `${language}: descrição do produto está pequena`);
      if (amounts.length === 2) {
        const retailPrice = textElements.find((match) => match[2] === amounts[0]);
        assert.ok(retailPrice, `${language}: preço de varejo não aparece`);
        assert.equal(Number(retailPrice[1]), Number(price[1]), `${language}: os preços devem ter o mesmo tamanho`);
      }
    }
  }
});

test("printer configuration is inferred from the .env values", () => {
  assert.equal(printerConfigFromEnv({ IMPRESSORA_IP: "192.168.0.50" }).mode, "rede");
  assert.equal(printerConfigFromEnv({ IMPRESSORA_NOME: "Elgin_L42" }, "darwin").mode, "cups");
  assert.equal(printerConfigFromEnv({ IMPRESSORA_NOME: "ELGIN" }, "win32").mode, "windows");
  const windowsPrinter = printerConfigFromEnv({
    IMPRESSORA_MODO: "windows",
    IMPRESSORA_NOME: "ELGIN L42PRO FULL",
  }, "win32");
  assert.equal(windowsPrinter.name, "ELGIN L42PRO FULL");
  assert.equal(printerProblem(windowsPrinter), null);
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
