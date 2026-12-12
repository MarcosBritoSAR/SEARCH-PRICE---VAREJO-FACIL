import test from "node:test";
import assert from "node:assert/strict";
import { normalizeBarcode, VarejoApiClient } from "../src/varejo-api.mjs";

test("normalizes EAN-13 to the 14-digit code stored by Varejo Fácil", () => {
  assert.equal(normalizeBarcode("7899576000483"), "07899576000483");
  assert.equal(normalizeBarcode("07899576000483"), "07899576000483");
});

test("rejects malformed or unsupported barcodes", () => {
  assert.throws(() => normalizeBarcode("789957600048x"), /EAN válido/);
  assert.throws(() => normalizeBarcode("12345"), /EAN válido/);
});

test("looks up the EAN and returns the price for the configured store", async () => {
  const calls = [];
  const fetchImpl = async (input, options = {}) => {
    const url = new URL(input);
    calls.push({ url, options });

    if (url.pathname.endsWith("/auth")) {
      return new Response(null, { status: 200, headers: { authorization: "test-access-token" } });
    }
    if (url.pathname.endsWith("/codigos-auxiliares")) {
      assert.equal(url.searchParams.get("q"), 'id=="07899576000483"');
      return Response.json({
        items: [{ id: "07899576000483", tipo: "EAN", produtoId: 6590 }],
      });
    }
    if (url.pathname.endsWith("/produtos/6590/precos")) {
      return Response.json([
        { lojaId: 2, precoVenda1: 12.5, precoOferta1: 0 },
        { lojaId: 1, precoVenda1: 11.49, precoOferta1: 0, dataUltimoReajustePreco1: "2026-12-01T13:41:29Z" },
      ]);
    }
    if (url.pathname.endsWith("/produtos/6590")) {
      return Response.json({ id: 6590, descricao: "MOSQUITO INCENSO NATURAL" });
    }
    throw new Error(`Unexpected API request: ${url.pathname}`);
  };

  const api = new VarejoApiClient({
    apiBaseUrl: "https://example.test/api",
    storeId: 1,
    fetchImpl,
  });
  await api.login("read-only-user", "secret");
  const result = await api.lookup("7899576000483");

  assert.equal(result.productId, 6590);
  assert.equal(result.description, "MOSQUITO INCENSO NATURAL");
  assert.equal(result.salePrice, 11.49);
  assert.equal(calls.length, 4);
  assert.equal(calls[1].options.headers.authorization, "test-access-token");
});

test("requires a logged-in API session before lookup", async () => {
  const api = new VarejoApiClient({ apiBaseUrl: "https://example.test/api", storeId: 1 });
  await assert.rejects(api.lookup("7899576000483"), /Conecte-se à API/);
});

test("falls back to the 13-digit code when the 14-digit form is not registered", async () => {
  const fetchImpl = async (input) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/auth")) return Response.json({ accessToken: "t1" });
    if (url.pathname.endsWith("/codigos-auxiliares")) {
      const q = url.searchParams.get("q");
      return Response.json({
        items: q === 'id=="7891000100103"' ? [{ id: "7891000100103", tipo: "LITERAL", produtoId: 10 }] : [],
      });
    }
    if (url.pathname.endsWith("/produtos/10/precos")) return Response.json([{ lojaId: 1, precoVenda1: 5 }]);
    if (url.pathname.endsWith("/produtos/10")) return Response.json({ id: 10, descricao: "LEITE" });
    throw new Error(`Unexpected API request: ${url.pathname}`);
  };
  const api = new VarejoApiClient({ apiBaseUrl: "https://example.test/api", storeId: 1, fetchImpl });
  await api.login("u", "p");
  const result = await api.lookup("7891000100103");
  assert.equal(result.productId, 10);
  assert.equal(result.salePrice, 5);
});

test("renews an expired session with the refresh token", async () => {
  let refreshed = false;
  const fetchImpl = async (input, options = {}) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/auth")) return Response.json({ accessToken: "old", refreshToken: "r1" });
    if (url.pathname.endsWith("/auth/refresh")) {
      assert.equal(options.headers.authorization, "r1");
      refreshed = true;
      return Response.json({ accessToken: "new" });
    }
    if (options.headers.authorization === "old") return new Response(null, { status: 401 });
    if (url.pathname.endsWith("/codigos-auxiliares")) {
      return Response.json({ items: [{ id: "07899576000483", tipo: "EAN", produtoId: 1 }] });
    }
    if (url.pathname.endsWith("/produtos/1/precos")) return Response.json([{ lojaId: 1, precoVenda1: 2 }]);
    if (url.pathname.endsWith("/produtos/1")) return Response.json({ descricao: "X" });
    throw new Error(`Unexpected API request: ${url.pathname}`);
  };
  const api = new VarejoApiClient({ apiBaseUrl: "https://example.test/api", storeId: 1, fetchImpl });
  await api.login("u", "p");
  const result = await api.lookup("7899576000483");
  assert.ok(refreshed);
  assert.equal(result.salePrice, 2);
});

test("logs in automatically with stored credentials and again after the session expires", async () => {
  let logins = 0;
  let firstCall = true;
  const fetchImpl = async (input) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/auth")) {
      logins += 1;
      return Response.json({ accessToken: `t${logins}` });
    }
    if (firstCall) {
      firstCall = false;
      return new Response(null, { status: 401 });
    }
    if (url.pathname.endsWith("/codigos-auxiliares")) {
      return Response.json({ items: [{ id: "07899576000483", tipo: "EAN", produtoId: 1 }] });
    }
    if (url.pathname.endsWith("/produtos/1/precos")) return Response.json([{ lojaId: 1, precoVenda1: 3 }]);
    if (url.pathname.endsWith("/produtos/1")) return Response.json({ descricao: "X" });
    throw new Error(`Unexpected API request: ${url.pathname}`);
  };
  const api = new VarejoApiClient({ apiBaseUrl: "https://example.test/api", storeId: 1, fetchImpl });
  api.setCredentials("u", "p");
  const result = await api.lookup("7899576000483");
  assert.equal(logins, 2);
  assert.equal(result.salePrice, 3);
});

test("lists store prices changed in the period, across pages, filtering locally too", async () => {
  const queries = [];
  const all = [
    { lojaId: 1, produtoId: 1, precoVenda1: 5, dataUltimoReajustePreco1: "2026-12-07" },
    { lojaId: 1, produtoId: 2, precoVenda1: 6, dataUltimoReajustePreco1: "2026-01-01", dataUltimoReajustePreco2: "2026-12-07" },
    { lojaId: 1, produtoId: 3, precoVenda1: 7, dataUltimoReajustePreco1: "2026-11-30" },
    { lojaId: 2, produtoId: 4, precoVenda1: 8, dataUltimoReajustePreco1: "2026-12-07" },
  ];
  const fetchImpl = async (input) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/auth")) return Response.json({ accessToken: "t" });
    if (url.pathname.endsWith("/v1/produto/precos")) {
      queries.push(url.searchParams.get("q"));
      const start = Number(url.searchParams.get("start"));
      const count = Number(url.searchParams.get("count"));
      return Response.json({ start, count, total: all.length, items: all.slice(start, start + count) });
    }
    throw new Error(`Unexpected ${url.pathname}`);
  };
  const api = new VarejoApiClient({ apiBaseUrl: "https://example.test/api", storeId: 1, fetchImpl });
  api.setCredentials("u", "p");
  const original = api.listAll.bind(api);
  api.listAll = (path, q, op) => original(path, q, op, { pageSize: 2 });
  const result = await api.listPriceChanges("2026-12-07", "2026-12-07");
  assert.deepEqual(result.map((p) => p.produtoId), [1, 2]);
  assert.equal(queries[0], "lojaId==1;(dataUltimoReajustePreco1=ge=2026-12-07;dataUltimoReajustePreco1=le=2026-12-07,dataUltimoReajustePreco2=ge=2026-12-07;dataUltimoReajustePreco2=le=2026-12-07)");
  assert.equal(queries.length, 2); // duas páginas
});

test("falls back to one query per date field when the API rejects the OR filter", async () => {
  const queries = [];
  const fetchImpl = async (input) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/auth")) return Response.json({ accessToken: "t" });
    const q = url.searchParams.get("q");
    queries.push(q);
    if (q.includes(",")) return new Response("bad", { status: 400 });
    const items = q.includes("Preco1")
      ? [{ lojaId: 1, produtoId: 1, precoVenda1: 5, dataUltimoReajustePreco1: "2026-12-07" }]
      : [{ lojaId: 1, produtoId: 1, precoVenda1: 5, dataUltimoReajustePreco1: "2026-12-07", dataUltimoReajustePreco2: "2026-12-07" }];
    return Response.json({ start: 0, count: 200, total: items.length, items });
  };
  const api = new VarejoApiClient({ apiBaseUrl: "https://example.test/api", storeId: 1, fetchImpl });
  api.setCredentials("u", "p");
  const result = await api.listPriceChanges("2026-12-07", "2026-12-07");
  assert.equal(result.length, 1);
  assert.equal(queries.length, 3);
});

test("rejects invalid periods", async () => {
  const api = new VarejoApiClient({ apiBaseUrl: "https://example.test/api", storeId: 1, fetchImpl: async () => Response.json({}) });
  await assert.rejects(api.listPriceChanges("07/12/2026", "2026-12-07"), /Data inicial inválida/);
  await assert.rejects(api.listPriceChanges("2026-12-08", "2026-12-07"), /maior que a data final/);
});

test("stock sums every stock location of the store and ignores other stores", async () => {
  const queries = [];
  const fetchImpl = async (input) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/auth")) return Response.json({ accessToken: "t" });
    if (url.pathname.endsWith("/v1/estoque/saldos")) {
      queries.push(url.searchParams.get("q"));
      return Response.json({ start: 0, count: 500, total: 4, items: [
        { lojaId: 1, produtoId: 10, localId: 1, saldo: 2 },
        { lojaId: 1, produtoId: 10, localId: 2, saldo: -1 },
        { lojaId: 2, produtoId: 11, localId: 1, saldo: 50 },
        { lojaId: 1, produtoId: 11, localId: 1, saldo: 0 },
      ] });
    }
    throw new Error(`Unexpected ${url.pathname}`);
  };
  const api = new VarejoApiClient({ apiBaseUrl: "https://example.test/api", storeId: 1, fetchImpl });
  api.setCredentials("u", "p");
  const stock = await api.fetchStock([10, 11, 12]);
  assert.deepEqual([...stock], [[10, 1], [11, 0], [12, 0]]);
  assert.equal(queries[0], "lojaId==1;produtoId=in=(10,11,12)");
});
