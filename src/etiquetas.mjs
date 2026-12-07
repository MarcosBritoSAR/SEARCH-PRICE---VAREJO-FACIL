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
  const candidates = element.fixedSize ? [element.fixedSize] : sizesFor(language, element.height);
  for (const size of candidates) {
    const result = wrap(language, text, size, element.maxWidth, maxLines);
    const lineHeight = Math.round(size.height * 1.12);
    if (result.fits && result.lines.length * lineHeight <= element.height) {
      chosen = { size, lines: result.lines };
      break;
    }
  }
  if (!chosen) {
    const size = element.fixedSize ?? smallestSize(language);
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

function priceBlock(language, { x, y, width, height, value, numberSize, reverse = false }) {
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
    fixedSize: numberSize,
    reverse,
  });
  const totalWidth = symbolProbe.width + gap + number.width;
  const startX = x + Math.max(0, Math.round((width - totalWidth) / 2));
  const symbol = { ...symbolProbe, x: startX, y: y + Math.round(height * 0.08), boxX: startX, boxWidth: symbolProbe.width, align: "left" };
  const big = { ...number, x: startX + symbolProbe.width + gap, boxX: startX + symbolProbe.width + gap, boxWidth: number.width, align: "left" };
  return [symbol, big];
}

function sharedPriceNumberSize(language, values, width, height) {
  const symbolHeight = Math.round(height * 0.34);
  const [symbol] = fitText(language, { text: "R$", x: 0, y: 0, maxWidth: width, height: symbolHeight });
  const gap = Math.round(height * 0.06);
  const longestPrice = values.map(formatPrice).sort((a, b) => b.length - a.length)[0];
  const [number] = fitText(language, {
    text: longestPrice,
    x: 0,
    y: 0,
    maxWidth: width - symbol.width - gap,
    height,
  });
  return number.size;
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

function reverseBand(language, { x, y, width, height, text, maxLines = 1 }) {
  const pad = Math.max(2, Math.round(height * 0.12));
  const items = language === "ZPL" ? [{ kind: "box", x, y, w: width, h: height, fill: true }] : [];
  items.push(...fitText(language, {
    text,
    x: x + pad,
    y: y + pad,
    maxWidth: width - 2 * pad,
    height: height - 2 * pad,
    maxLines,
    align: "center",
    reverse: language === "ZPL",
  }));
  return items;
}

function retailLayout(language, data, W, H, mx, my) {
  const inner = W - 2 * mx;
  const { items, contentY } = labelHeader(language, data, W, H, mx, my);
  const rowHeight = Math.round(H * 0.12);
  const badgeWidth = Math.round(inner * 0.24);
  const offer = Boolean(data.offerPrice);

  items.push(...reverseBand(language, {
    x: mx, y: contentY, width: badgeWidth, height: rowHeight,
    text: offer ? "OFERTA" : "VAREJO",
  }));
  items.push(...fitText(language, {
    text: offer ? `DE R$ ${formatPrice(data.retailPrice)}` : "PREÇO UNITÁRIO",
    x: mx + badgeWidth + Math.round(H * 0.025),
    y: contentY,
    maxWidth: inner - badgeWidth - Math.round(H * 0.025),
    height: rowHeight,
    align: "right",
  }));

  const footerY = H - my - Math.round(H * 0.09);
  const priceTop = contentY + rowHeight + Math.round(H * 0.025);
  const priceHeight = footerY - priceTop - Math.round(H * 0.03);
  items.push(...priceBlock(language, {
    x: mx,
    y: priceTop,
    width: inner,
    height: priceHeight,
    value: data.offerPrice ?? data.retailPrice,
  }));
  addLabelFooter(items, language, data, W, H, mx, my);
  return items;
}

function wholesaleLayout(language, data, W, H, mx, my) {
  const inner = W - 2 * mx;
  const { items, contentY } = labelHeader(language, data, W, H, mx, my);
  const rowHeight = Math.round(H * 0.12);
  const gap = Math.round(H * 0.025);
  const panelWidth = Math.floor((inner - gap) / 2);
  const wholesaleX = mx + panelWidth + gap;
  const badgeGap = Math.max(2, Math.round(H * 0.006));
  const badgeWidth = Math.round(panelWidth * 0.38);
  const retailValue = data.offerPrice ?? data.retailPrice;
  const wholesaleValue = data.wholesaleOfferPrice ?? data.wholesalePrice;
  const minimum = `A PARTIR DE ${quantity.format(data.minQuantity)} ${data.unit || "UN"}`;

  items.push(...fitText(language, {
    text: data.offerPrice ? "VAREJO - OFERTA" : "VAREJO",
    x: mx,
    y: contentY,
    maxWidth: panelWidth,
    height: rowHeight,
    align: "center",
  }));
  items.push(...reverseBand(language, {
    x: wholesaleX,
    y: contentY,
    width: badgeWidth,
    height: rowHeight,
    text: data.wholesaleOfferPrice ? "ATACADO OFERTA" : "ATACADO",
    maxLines: 2,
  }));
  items.push(...fitText(language, {
    text: minimum,
    x: wholesaleX + badgeWidth + badgeGap,
    y: contentY,
    maxWidth: panelWidth - badgeWidth - badgeGap,
    height: rowHeight,
    align: "center",
    maxLines: 2,
  }));

  const footerY = H - my - Math.round(H * 0.09);
  const priceTop = contentY + rowHeight + Math.round(H * 0.025);
  const priceHeight = footerY - priceTop - Math.round(H * 0.03);
  const numberSize = sharedPriceNumberSize(language, [retailValue, wholesaleValue], panelWidth, priceHeight);
  items.push(...priceBlock(language, {
    x: mx,
    y: priceTop,
    width: panelWidth,
    height: priceHeight,
    value: retailValue,
    numberSize,
  }));
  items.push(...priceBlock(language, {
    x: wholesaleX,
    y: priceTop,
    width: panelWidth,
    height: priceHeight,
    value: wholesaleValue,
    numberSize,
    reverse: true,
  }));
  addLabelFooter(items, language, data, W, H, mx, my);
  return items;
}

function labelHeader(language, data, W, H, mx, my) {
  const inner = W - 2 * mx;
  const titleHeight = Math.round(H * 0.16);
  const separatorY = my + titleHeight + Math.round(H * 0.015);
  const items = fitText(language, {
    text: data.name,
    x: mx,
    y: my,
    maxWidth: inner,
    height: titleHeight,
    maxLines: 2,
  });
  if (language === "ZPL") items.push({ kind: "box", x: mx, y: separatorY, w: inner, h: 2, fill: true });
  return { items, contentY: separatorY + Math.round(H * 0.03) };
}

function addLabelFooter(items, language, data, W, H, mx, my) {
  const inner = W - 2 * mx;
  const height = Math.round(H * 0.09);
  const y = H - my - height;
  if (language === "ZPL") {
    items.push({ kind: "box", x: mx, y: y - Math.round(H * 0.02), w: inner, h: 2, fill: true });
  }
  items.push(...footer(language, data, { x: mx, y, width: inner, height }));
}

// Monta a etiqueta a partir do resultado da consulta (varejo-api.mjs → lookup).
export function buildLabel(product, config, { copies = 1, printedAt = new Date() } = {}) {
  // Bloqueio absoluto: nenhuma etiqueta sai com preço zerado, negativo ou ausente,
  // venha a impressão da consulta individual ou do lote.
  const retail = product.retailPrice;
  if (typeof retail !== "number" || !Number.isFinite(retail) || retail <= 0) {
    throw Object.assign(
      new Error("Produto sem preço de venda válido (R$ 0,00, negativo ou não informado). A etiqueta não foi impressa."),
      { status: 422, code: "PRECO_INVALIDO" },
    );
  }
  const dotsPerMm = config.dpi / 25.4;
  const W = Math.round(config.widthMm * dotsPerMm);
  const H = Math.round(config.heightMm * dotsPerMm);
  const mx = Math.round(4 * dotsPerMm);
  const my = Math.round(2 * dotsPerMm);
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
    ? wholesaleLayout(config.language, data, W, H, mx, my)
    : retailLayout(config.language, data, W, H, mx, my);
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
  for (const item of items) {
    if (item.kind === "box") continue;
    const { font, hm, vm } = item.size;
    lines.push(`A${item.x},${item.y},0,${font},${hm},${vm},${item.reverse ? "R" : "N"},${quote(item.text)}`);
  }
  lines.push(`P${copies}`, "");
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
    if (item.reverse) {
      parts.push(`<rect x="${item.x}" y="${item.y}" width="${item.width}" height="${item.size.height}" fill="#111"/>`);
    }
    parts.push(
      `<text x="${item.x}" y="${item.y + Math.round(item.size.height * 0.86)}" font-family="${family}"`
      + ` font-weight="700" font-size="${fontSize}" fill="${item.reverse ? "#fff" : "#111"}"`
      + ` textLength="${item.width}" lengthAdjust="spacingAndGlyphs">${escapeXml(item.text)}</text>`,
    );
  }
  parts.push("</svg>");
  return parts.join("");
}
