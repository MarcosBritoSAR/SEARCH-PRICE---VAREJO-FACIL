// Leitor de código de barras EAN-13 / EAN-8 / UPC-A a partir de uma imagem
// (quadro da câmera ou foto). Usado quando o navegador não tem leitor próprio
// (BarcodeDetector), como no Safari do iPhone. Sem dependências.
(function (global) {
  // Larguras (em módulos) dos dígitos no código L: espaço, barra, espaço, barra.
  const L = ["3211", "2221", "2122", "1411", "1132", "1231", "1114", "1312", "1213", "3112"].map((p) => [...p].map(Number));
  const G = L.map((p) => [...p].reverse());
  const PARITY = ["LLLLLL", "LLGLGG", "LLGGLG", "LLGGGL", "LGLLGG", "LGGLLG", "LGGGLL", "LGLGLG", "LGLGGL", "LGGLGL"];

  // Compara as 4 faixas de um dígito com os padrões. Usa principalmente as
  // distâncias entre bordas do mesmo tipo (barra+espaço), que não mudam quando
  // a tinta/desfoque "engorda" as barras, e confere também as larguras.
  function matchDigit(widths, tables) {
    const total = widths[0] + widths[1] + widths[2] + widths[3];
    const unit = total / 7;
    const w = widths.map((value) => value / unit);
    const e = [w[0] + w[1], w[1] + w[2], w[2] + w[3]];
    let best = null;
    let second = Infinity;
    for (const [kind, table] of tables) {
      for (let digit = 0; digit < 10; digit += 1) {
        const p = table[digit];
        const error = Math.abs(e[0] - p[0] - p[1]) + Math.abs(e[1] - p[1] - p[2]) + Math.abs(e[2] - p[2] - p[3])
          + 0.35 * (Math.abs(w[0] - p[0]) + Math.abs(w[1] - p[1]) + Math.abs(w[2] - p[2]) + Math.abs(w[3] - p[3]));
        if (!best || error < best.error) {
          if (best) second = Math.min(second, best.error);
          best = { digit, kind, error };
        } else if (error < second) second = error;
      }
    }
    // exige um vencedor claro (sem empate entre dois dígitos)
    return best && best.error < 1.5 && second - best.error > 0.15 ? best : null;
  }

  function guardOk(runs, start, count, unit) {
    for (let i = 0; i < count; i += 1) {
      const ratio = runs[start + i] / unit;
      if (ratio < 0.45 || ratio > 1.9) return false;
    }
    return true;
  }

  function checksumOk(digits) {
    let sum = 0;
    const n = digits.length;
    for (let i = 0; i < n - 1; i += 1) {
      const fromRight = n - 1 - i; // posição a partir do dígito verificador
      sum += digits[i] * (fromRight % 2 === 1 ? 3 : 1);
    }
    return (10 - (sum % 10)) % 10 === digits[n - 1];
  }

  // runs: larguras alternadas começando por uma BARRA (preto).
  function decodeRuns(runs) {
    for (let i = 0; i + 43 <= runs.length; i += 2) {
      const unit = (runs[i] + runs[i + 1] + runs[i + 2]) / 3;
      if (!guardOk(runs, i, 3, unit)) continue;
      // zona de silêncio antes do código (espaço largo)
      if (i > 0 && runs[i - 1] < unit * 3) continue;
      const result = tryEan13(runs, i) ?? tryEan8(runs, i);
      if (result) return result;
    }
    return null;
  }

  function tryEan13(runs, i) {
    if (i + 59 > runs.length) return null;
    let p = i + 3;
    const left = [];
    let parity = "";
    for (let d = 0; d < 6; d += 1, p += 4) {
      const m = matchDigit(runs.slice(p, p + 4), [["L", L], ["G", G]]);
      if (!m) return null;
      left.push(m.digit);
      parity += m.kind;
    }
    const unit = runs.slice(i, i + 3).reduce((a, b) => a + b, 0) / 3;
    if (!guardOk(runs, p, 5, unit)) return null;
    p += 5;
    const right = [];
    for (let d = 0; d < 6; d += 1, p += 4) {
      const m = matchDigit(runs.slice(p, p + 4), [["R", L]]);
      if (!m) return null;
      right.push(m.digit);
    }
    if (!guardOk(runs, p, 3, unit)) return null;
    const first = PARITY.indexOf(parity);
    if (first < 0) return null;
    const digits = [first, ...left, ...right];
    return checksumOk(digits) ? digits.join("") : null;
  }

  function tryEan8(runs, i) {
    if (i + 43 > runs.length) return null;
    let p = i + 3;
    const digits = [];
    for (let d = 0; d < 4; d += 1, p += 4) {
      const m = matchDigit(runs.slice(p, p + 4), [["L", L]]);
      if (!m) return null;
      digits.push(m.digit);
    }
    const unit = runs.slice(i, i + 3).reduce((a, b) => a + b, 0) / 3;
    if (!guardOk(runs, p, 5, unit)) return null;
    p += 5;
    for (let d = 0; d < 4; d += 1, p += 4) {
      const m = matchDigit(runs.slice(p, p + 4), [["R", L]]);
      if (!m) return null;
      digits.push(m.digit);
    }
    if (!guardOk(runs, p, 3, unit)) return null;
    // depois do EAN-8 precisa vir zona de silêncio (evita ler pedaço de EAN-13)
    if (p + 3 < runs.length && runs[p + 3] < unit * 3) return null;
    return checksumOk(digits) ? digits.join("") : null;
  }

  // Binariza uma linha com limiar adaptativo e devolve as larguras das faixas.
  function lineRuns(input, smooth = true) {
    const n = input.length;
    // suaviza a linha (1-2-1) para tirar o ruído do sensor da câmera
    const values = new Float32Array(n);
    for (let i = 0; i < n; i += 1) {
      values[i] = smooth
        ? (input[Math.max(0, i - 1)] + 2 * input[i] + input[Math.min(n - 1, i + 1)]) / 4
        : input[i];
    }
    // limiar local = meio do caminho entre o mais escuro e o mais claro por perto
    const window = Math.max(8, Math.round(n / 14));
    const mid = new Float32Array(n);
    for (let i = 0; i < n; i += 1) {
      let min = 255;
      let max = 0;
      for (let j = Math.max(0, i - window), end = Math.min(n - 1, i + window); j <= end; j += 1) {
        const v = values[j];
        if (v < min) min = v;
        if (v > max) max = v;
      }
      mid[i] = max - min < 30 ? -1 : (min + max) / 2;
    }
    let lo = 255;
    let hi = 0;
    for (let i = 0; i < n; i += 1) {
      if (values[i] < lo) lo = values[i];
      if (values[i] > hi) hi = values[i];
    }
    // Histerese: só troca de cor quando passa claramente da média local, assim
    // o ruído da câmera não quebra as faixas brancas em pedacinhos.
    const delta = Math.max(1.5, (hi - lo) * 0.03);
    const runs = [];
    let current = null;
    let length = 0;
    let black = false;
    for (let i = 0; i < n; i += 1) {
      const mean = mid[i] < 0 ? (lo + hi) / 2 : mid[i];
      if (black && values[i] > mean + delta) black = false;
      else if (!black && values[i] < mean - delta) black = true;
      if (black === current) length += 1;
      else {
        if (current !== null) runs.push([current, length]);
        current = black;
        length = 1;
      }
    }
    runs.push([current, length]);
    // começa na primeira barra preta, mas guarda o espaço antes (zona de silêncio)
    const firstBlack = runs.findIndex(([black]) => black);
    if (firstBlack < 0) return null;
    const out = [];
    const lead = firstBlack > 0 ? runs[firstBlack - 1][1] : 0;
    for (let i = firstBlack; i < runs.length; i += 1) out.push(runs[i][1]);
    return { runs: out, lead };
  }

  function decodeLine(values) {
    for (const smooth of [true, false]) {
      for (const line of [values, Array.prototype.slice.call(values).reverse()]) {
        const parsed = lineRuns(line, smooth);
        if (!parsed) continue;
        const found = decodeRuns(parsed.runs);
        if (found) return found;
      }
    }
    return null;
  }

  // imageData: { width, height, data (RGBA) } — de um <canvas> ou foto.
  function decodeImageData(imageData, { rows = 24, columns = 12 } = {}) {
    const { width, height, data } = imageData;
    const gray = new Uint8ClampedArray(width * height);
    for (let i = 0, j = 0; i < gray.length; i += 1, j += 4) {
      gray[i] = (data[j] * 77 + data[j + 1] * 150 + data[j + 2] * 29) >> 8;
    }
    const row = new Uint8ClampedArray(width);
    // linhas horizontais, do centro para as bordas
    const order = [];
    for (let k = 0; k < rows; k += 1) {
      const offset = Math.ceil(k / 2) * (k % 2 ? 1 : -1);
      order.push(0.5 + offset / (rows + 2));
    }
    for (const fraction of order) {
      const y = Math.min(height - 1, Math.max(0, Math.round(fraction * height)));
      for (let x = 0; x < width; x += 1) {
        // média de 3 linhas vizinhas reduz o ruído
        const a = gray[Math.max(0, y - 1) * width + x];
        const b = gray[y * width + x];
        const c = gray[Math.min(height - 1, y + 1) * width + x];
        row[x] = (a + b * 2 + c) >> 2;
      }
      const found = decodeLine(row);
      if (found) return found;
    }
    // linhas verticais (código de barras de pé)
    const col = new Uint8ClampedArray(height);
    for (let k = 0; k < columns; k += 1) {
      const x = Math.round(((k + 1) / (columns + 1)) * width);
      for (let y = 0; y < height; y += 1) col[y] = gray[y * width + x];
      const found = decodeLine(col);
      if (found) return found;
    }
    return null;
  }

  const api = { decodeImageData, decodeLine, checksumOk, lineRuns, decodeRuns };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else global.EanReader = api;
})(typeof window !== "undefined" ? window : globalThis);
