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
