import test from "node:test";
import assert from "node:assert/strict";
import "../public/leitor-ean.js";

const { decodeImageData } = globalThis.EanReader;
const L = ["0001101", "0011001", "0010011", "0111101", "0100011", "0110001", "0101111", "0111011", "0110111", "0001011"];
const G = ["0100111", "0110011", "0011011", "0100001", "0011101", "0111001", "0000101", "0010001", "0001001", "0010111"];
const R = ["1110010", "1100110", "1101100", "1000010", "1011100", "1001110", "1010000", "1000100", "1001000", "1110100"];
const PARITY = ["LLLLLL", "LLGLGG", "LLGGLG", "LLGGGL", "LGLLGG", "LGGLLG", "LGGGLL", "LGLGLG", "LGLGGL", "LGGLGL"];

function bits(code) {
  let out = "101";
  for (let i = 0; i < 6; i += 1) out += (PARITY[+code[0]][i] === "L" ? L : G)[+code[i + 1]];
  out += "01010";
  for (let i = 7; i < 13; i += 1) out += R[+code[i]];
  return `${out}101`;
}

// imagem cinza com o código, ruído e uma leve sombra (como a câmera vê)
function image(code, { module = 3, noise = 8, seed = 1 } = {}) {
  const pattern = bits(code);
  const width = pattern.length * module + 80;
  const height = 60;
  const data = new Uint8ClampedArray(width * height * 4);
  let s = seed;
  const rand = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = Math.floor((x - 40) / module);
      const black = i >= 0 && i < pattern.length && pattern[i] === "1";
      const shade = 0.75 + 0.25 * (x / width);
      const v = (black ? 30 : 235) * shade + (rand() - 0.5) * 2 * noise;
      data.set([v, v, v, 255], (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

test("lê EAN-13 com ruído e sombra", () => {
  for (const code of ["7891107101621", "7894900011517", "7896006716112"]) {
    assert.equal(decodeImageData(image(code)), code);
  }
});

test("lê o código de cabeça para baixo", () => {
  const img = image("7894900011517");
  const flipped = new Uint8ClampedArray(img.data.length);
  for (let i = 0; i < img.width * img.height; i += 1) {
    flipped.set(img.data.subarray(i * 4, i * 4 + 4), (img.width * img.height - 1 - i) * 4);
  }
  assert.equal(decodeImageData({ ...img, data: flipped }), "7894900011517");
});

test("não aceita código com dígito verificador errado", () => {
  assert.equal(decodeImageData(image("7890000000303")), null);
});
