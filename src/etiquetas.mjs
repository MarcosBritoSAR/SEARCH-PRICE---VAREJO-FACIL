// Etiquetas de preço para a Elgin (Bematech) L42 Pro.
//
// A L42 Pro reconhece automaticamente as linguagens EPL, ZPL, PPLA e PPLB.
// Geramos EPL por padrão (aceito por qualquer firmware da L42 Pro) e ZPL como
// opção (só nos firmwares mais novos). O desenho da etiqueta é montado uma vez
// em coordenadas de pontos (dots) e depois convertido para a linguagem
// escolhida e para uma prévia em SVG — assim a prévia na tela usa exatamente as
// mesmas posições e tamanhos que vão para a impressora.

const EPL_FONTS = [
  { id: "1", w: 8, h: 12 },
  { id: "2", w: 10, h: 16 },
  { id: "3", w: 12, h: 20 },
  { id: "4", w: 14, h: 24 },
];
const ZPL_ADVANCE = 0.6; // largura média estimada de um caractere da fonte 0 em relação a w

export const LABEL_MODELS = {
  varejo: "Etiqueta de varejo",
  atacado: "Etiqueta de atacado",
};

export function labelConfigFromEnv(env = process.env) {
  const number = (value, fallback) => {
    const parsed = Number(String(value ?? "").replace(",", "."));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };
  const language = String(env.ETIQUETA_LINGUAGEM ?? "EPL").trim().toUpperCase();
  return {
    language: language === "ZPL" ? "ZPL" : "EPL",
    widthMm: number(env.ETIQUETA_LARGURA_MM, 60),
    heightMm: number(env.ETIQUETA_ALTURA_MM, 40),
    gapMm: number(env.ETIQUETA_ESPACO_MM, 3),
    dpi: number(env.ETIQUETA_DPI, 203),
  };
}

// ---------- formatação ----------

const money = new Intl.NumberFormat("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const quantity = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 3 });

export function formatPrice(value) {
  return money.format(value);
}

function plain(text) {
  return String(text ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\x20-\x7e]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

function formatDate(date) {
  const dd = String(date.getDate()).padStart(2, "0");
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  return `${dd}/${mm}/${date.getFullYear()}`;
}

// ---------- medidas e ajuste de texto ----------

function eplCandidates() {
  const options = [];
  for (const font of EPL_FONTS) {
    for (let vm = 1; vm <= 9; vm += 1) {
      for (let hm = Math.max(1, Math.ceil(vm * 0.6)); hm <= Math.min(6, vm); hm += 1) {
        // evita letras muito espremidas (largura mínima de 60% da altura)
        options.push({ font: font.id, hm, vm, charWidth: font.w * hm, height: font.h * vm });
      }
    }
  }
  // Maior altura primeiro; com a mesma altura, o mais largo (menos espremido).
  return options.sort((a, b) => b.height - a.height || b.charWidth - a.charWidth);
}
const EPL_OPTIONS = eplCandidates();

function measure(language, text, size) {
  return language === "EPL"
    ? text.length * size.charWidth
    : Math.ceil(text.length * size.w * ZPL_ADVANCE);
}

function sizesFor(language, targetHeight) {
  if (language === "EPL") {
    return EPL_OPTIONS.filter((option) => option.height <= targetHeight);
  }
  const sizes = [];
  for (let h = Math.round(targetHeight); h >= 12; h -= 2) {
    // primeiro a proporção natural, depois versões mais estreitas
    for (const ratio of [1, 0.85, 0.7]) sizes.push({ h, w: Math.max(10, Math.round(h * ratio)), height: h });
  }
  return sizes;
}

function smallestSize(language) {
  return language === "EPL"
    ? { font: "1", hm: 1, vm: 1, charWidth: 8, height: 12 }
    : { h: 12, w: 10, height: 12 };
}

function wrap(language, text, size, maxWidth, maxLines) {
  const words = text.split(" ").filter(Boolean);
  const lines = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (measure(language, candidate, size) <= maxWidth) {
      current = candidate;
      continue;
    }
    if (current) lines.push(current);
    current = word;
    if (lines.length === maxLines) break;
  }
  if (current && lines.length < maxLines) lines.push(current);
  const fits = lines.length <= maxLines
    && lines.join(" ").length === words.join(" ").length
    && lines.every((line) => measure(language, line, size) <= maxWidth);
  return { lines, fits };
}

function truncate(language, text, size, maxWidth) {
  let out = text;
  while (out.length > 1 && measure(language, out, size) > maxWidth) out = out.slice(0, -1);
  return out;
}

// Escolhe o maior tamanho que cabe e devolve as linhas já posicionadas.
function fitText(language, element) {
  const text = plain(element.text);
  const maxLines = element.maxLines ?? 1;
  let chosen = null;
  for (const size of sizesFor(language, element.height)) {
    const result = wrap(language, text, size, element.maxWidth, maxLines);
    if (result.fits) {
      chosen = { size, lines: result.lines };
      break;
    }
  }
  if (!chosen) {
    const size = smallestSize(language);
    const { lines } = wrap(language, text, size, element.maxWidth, maxLines);
    chosen = { size, lines: lines.slice(0, maxLines).map((line) => truncate(language, line, size, element.maxWidth)) };
  }

  const lineHeight = Math.round(chosen.size.height * 1.12);
  return chosen.lines.map((line, index) => {
    const width = measure(language, line, chosen.size);
    let x = element.x;
    if (element.align === "center") x = element.x + Math.round((element.maxWidth - width) / 2);
    if (element.align === "right") x = element.x + element.maxWidth - width;
    return {
      kind: "text",
      text: line,
      x: Math.max(0, x),
      y: element.y + index * lineHeight,
      width,
      size: chosen.size,
      boxX: element.x,
      boxWidth: element.maxWidth,
      align: element.align ?? "left",
      reverse: Boolean(element.reverse),
    };
  });
}

// ---------- desenho dos modelos ----------

function priceBlock(language, { x, y, width, height, value }) {
  // "R$" pequeno ao lado do número grande, o conjunto centralizado.
  const numberText = formatPrice(value);
  const symbolHeight = Math.round(height * 0.34);
  const [symbolProbe] = fitText(language, { text: "R$", x: 0, y: 0, maxWidth: width, height: symbolHeight });
  const gap = Math.round(height * 0.06);
  const [number] = fitText(language, {
    text: numberText,
    x: 0,
    y,
    maxWidth: width - symbolProbe.width - gap,
    height,
  });
  const totalWidth = symbolProbe.width + gap + number.width;
  const startX = x + Math.max(0, Math.round((width - totalWidth) / 2));
  const symbol = { ...symbolProbe, x: startX, y: y + Math.round(height * 0.08), boxX: startX, boxWidth: symbolProbe.width, align: "left" };
  const big = { ...number, x: startX + symbolProbe.width + gap, boxX: startX + symbolProbe.width + gap, boxWidth: number.width, align: "left" };
  return [symbol, big];
}

function footer(language, data, { x, y, width, height }) {
  const parts = [`COD ${data.productId}`];
  if (data.barcode) parts.push(data.barcode);
  const left = fitText(language, { text: parts.join("  "), x, y, maxWidth: Math.round(width * 0.68), height });
  const right = fitText(language, {
    text: formatDate(data.printedAt),
    x: x + Math.round(width * 0.68),
    y,
    maxWidth: width - Math.round(width * 0.68),
    height,
    align: "right",
  });
  return [...left, ...right];
}

function reverseBand(language, { x, y, width, height, text }) {
  const pad = Math.max(2, Math.round(height * 0.12));
  return [
    { kind: "box", x, y, w: width, h: height, fill: true },
    ...fitText(language, {
      text,
      x: x + pad,
      y: y + pad,
      maxWidth: width - 2 * pad,
      height: height - 2 * pad,
      align: "center",
      reverse: true,
    }),
  ];
}

function retailLayout(language, data, W, H, m) {
  const inner = W - 2 * m;
  const items = [];
  items.push(...fitText(language, {
    text: data.name, x: m, y: m, maxWidth: inner, height: Math.round(H * 0.12), maxLines: 2,
  }));

  const footerHeight = Math.round(H * 0.07);
  const footerY = H - m - footerHeight;
  let priceTop = Math.round(H * 0.38);
  let value = data.retailPrice;

  if (data.offerPrice) {
    value = data.offerPrice;
    const bandY = Math.round(H * 0.35);
    const bandH = Math.round(H * 0.11);
    items.push(...reverseBand(language, { x: m, y: bandY, width: Math.round(inner * 0.42), height: bandH, text: "OFERTA" }));
    items.push(...fitText(language, {
      text: `DE R$ ${formatPrice(data.retailPrice)}`,
      x: m + Math.round(inner * 0.46),
      y: bandY + Math.round(bandH * 0.15),
      maxWidth: inner - Math.round(inner * 0.46),
      height: Math.round(bandH * 0.75),
      align: "right",
    }));
    priceTop = bandY + bandH + Math.round(H * 0.04);
  }

  const priceHeight = footerY - priceTop - Math.round(H * 0.04);
  items.push(...priceBlock(language, { x: m, y: priceTop, width: inner, height: priceHeight, value }));
  items.push(...footer(language, data, { x: m, y: footerY, width: inner, height: footerHeight }));
  return items;
}

function wholesaleLayout(language, data, W, H, m) {
  const inner = W - 2 * m;
  const items = [];
  items.push(...fitText(language, {
    text: data.name, x: m, y: m, maxWidth: inner, height: Math.round(H * 0.095), maxLines: 2,
  }));

  // Linha do varejo: rótulo à esquerda, preço à direita (menor que o atacado).
  const rowY = Math.round(H * 0.27);
  const rowH = Math.round(H * 0.15);
  const retailValue = data.offerPrice ?? data.retailPrice;
  items.push(...fitText(language, {
    text: data.offerPrice ? "OFERTA VAREJO" : "VAREJO",
    x: m,
    y: rowY + Math.round(rowH * 0.3),
    maxWidth: Math.round(inner * 0.45),
    height: Math.round(rowH * 0.5),
  }));
  items.push(...fitText(language, {
    text: `R$ ${formatPrice(retailValue)}`,
    x: m + Math.round(inner * 0.45),
    y: rowY,
    maxWidth: inner - Math.round(inner * 0.45),
    height: rowH,
    align: "right",
  }));

  // Faixa invertida do atacado com a quantidade mínima.
  const bandY = rowY + rowH + Math.round(H * 0.03);
  const bandH = Math.round(H * 0.12);
  const unit = data.unit || "UN";
  const prefix = data.wholesaleOfferPrice ? "OFERTA ATACADO" : "ATACADO";
  items.push(...reverseBand(language, {
    x: m, y: bandY, width: inner, height: bandH,
    text: `${prefix} - A PARTIR DE ${quantity.format(data.minQuantity)} ${unit}`,
  }));

  const footerHeight = Math.round(H * 0.07);
  const footerY = H - m - footerHeight;
  const priceTop = bandY + bandH + Math.round(H * 0.03);
  const priceHeight = footerY - priceTop - Math.round(H * 0.03);
  items.push(...priceBlock(language, {
    x: m, y: priceTop, width: inner, height: priceHeight,
    value: data.wholesaleOfferPrice ?? data.wholesalePrice,
  }));
  items.push(...footer(language, data, { x: m, y: footerY, width: inner, height: footerHeight }));
  return items;
}

// Monta a etiqueta a partir do resultado da consulta (varejo-api.mjs → lookup).
export function buildLabel(product, config, { copies = 1, printedAt = new Date() } = {}) {
  const dotsPerMm = config.dpi / 25.4;
  const W = Math.round(config.widthMm * dotsPerMm);
  const H = Math.round(config.heightMm * dotsPerMm);
  const m = Math.round(2 * dotsPerMm);
  const model = product.wholesale ? "atacado" : "varejo";
  const data = {
    name: product.description || product.shortDescription || `PRODUTO ${product.productId}`,
    productId: product.productId,
    barcode: product.barcode,
    unit: plain(product.unit),
    retailPrice: product.retailPrice,
    offerPrice: product.offer?.price ?? null,
    wholesalePrice: product.wholesale?.price ?? null,
    wholesaleOfferPrice: product.wholesale?.offerPrice ?? null,
    minQuantity: product.wholesale?.minQuantity ?? null,
    printedAt,
  };
  const items = model === "atacado"
    ? wholesaleLayout(config.language, data, W, H, m)
    : retailLayout(config.language, data, W, H, m);
  const copiesCount = Math.min(99, Math.max(1, Math.trunc(Number(copies) || 1)));
  const gap = Math.round(config.gapMm * dotsPerMm);

  return {
    model,
    modelName: LABEL_MODELS[model],
    language: config.language,
    widthDots: W,
    heightDots: H,
    commands: config.language === "ZPL"
      ? toZpl(items, W, H, copiesCount)
      : toEpl(items, W, H, gap, copiesCount),
    svg: toSvg(items, W, H, config.language),
  };
}

// ---------- conversão para a linguagem da impressora ----------

function toEpl(items, W, H, gap, copies) {
  const quote = (text) => `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const lines = ["", "N", "ZT", `q${W}`, `Q${H},${gap}`];
  const inverted = [];
  for (const item of items) {
    if (item.kind === "box") {
      // A faixa é invertida (XOR) depois do texto, deixando as letras brancas.
      if (item.fill) inverted.push(`LE${item.x},${item.y},${item.w},${item.h}`);
      continue;
    }
    const { font, hm, vm } = item.size;
    lines.push(`A${item.x},${item.y},0,${font},${hm},${vm},N,${quote(item.text)}`);
  }
  lines.push(...inverted, `P${copies}`, "");
  return lines.join("\n");
}

function toZpl(items, W, H, copies) {
  const clean = (text) => text.replace(/[\^~]/g, " ");
  const out = ["^XA", "^CI28", `^PW${W}`, `^LL${H}`, "^LH0,0"];
  for (const item of items) {
    if (item.kind === "box") {
      out.push(`^FO${item.x},${item.y}^GB${item.w},${item.h},${item.h}^FS`);
      continue;
    }
    const just = { left: "L", center: "C", right: "R" }[item.align] ?? "L";
    out.push(
      `^FO${item.boxX},${item.y}^A0N,${item.size.h},${item.size.w}`
      + `^FB${item.boxWidth},1,0,${just},0${item.reverse ? "^FR" : ""}^FD${clean(item.text)}^FS`,
    );
  }
  out.push(`^PQ${copies}`, "^XZ", "");
  return out.join("\n");
}

// ---------- prévia ----------

function escapeXml(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function toSvg(items, W, H, language) {
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Prévia da etiqueta">`,
    `<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="10" fill="#fff" stroke="#c9d2cf"/>`,
  ];
  for (const item of items) {
    if (item.kind === "box") {
      parts.push(`<rect x="${item.x}" y="${item.y}" width="${item.w}" height="${item.h}" fill="#111"/>`);
      continue;
    }
    const family = language === "EPL"
      ? "'Courier New', monospace"
      : "'Arial Narrow', 'Roboto Condensed', Arial, sans-serif";
    const fontSize = Math.round(item.size.height * (language === "EPL" ? 1.05 : 1));
    parts.push(
      `<text x="${item.x}" y="${item.y + Math.round(item.size.height * 0.86)}" font-family="${family}"`
      + ` font-weight="700" font-size="${fontSize}" fill="${item.reverse ? "#fff" : "#111"}"`
      + ` textLength="${item.width}" lengthAdjust="spacingAndGlyphs">${escapeXml(item.text)}</text>`,
    );
  }
  parts.push("</svg>");
  return parts.join("");
}
