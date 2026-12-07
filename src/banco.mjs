// Banco de dados local (SQLite, embutido no Node 22.13+).
//
// Três coisas ficam separadas, em tabelas próprias:
//   historico_precos     → cada versão de preço já vista de cada produto
//                          (quando apareceu e quantas vezes mudou). Nunca é apagada.
//   etiquetas_impressas  → fila de controle: qual versão de qual produto já
//                          teve etiqueta impressa. "Limpar fila" só marca os
//                          registros como limpos (limpo_em); nada é apagado.
//   lotes_impressao      → cada envio para a impressora, com status
//                          (enviando, concluido, falhou, interrompido).
// "Pendentes" não é tabela: é o que está no período e não está na fila de controle.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS produtos (
  produto_id         INTEGER PRIMARY KEY,
  descricao          TEXT,
  descricao_reduzida TEXT,
  unidade            TEXT,
  ean                TEXT,
  atualizado_em      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS historico_precos (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  loja_id               INTEGER NOT NULL,
  produto_id            INTEGER NOT NULL,
  versao                TEXT NOT NULL,
  preco_varejo          REAL,
  preco_oferta          REAL,
  preco_atacado         REAL,
  qtd_min_atacado       REAL,
  preco_oferta_atacado  REAL,
  data_reajuste_varejo  TEXT,
  data_reajuste_atacado TEXT,
  primeira_vez_visto    TEXT NOT NULL,
  ultima_vez_visto      TEXT NOT NULL,
  UNIQUE (loja_id, produto_id, versao)
);
CREATE INDEX IF NOT EXISTS historico_por_produto ON historico_precos (loja_id, produto_id);

CREATE TABLE IF NOT EXISTS lotes_impressao (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  pedido_id     TEXT UNIQUE,
  origem        TEXT NOT NULL,
  fila          TEXT,
  status        TEXT NOT NULL,
  quantidade    INTEGER NOT NULL DEFAULT 0,
  solicitado_em TEXT NOT NULL,
  concluido_em  TEXT,
  erro          TEXT,
  resultado     TEXT
);

CREATE TABLE IF NOT EXISTS etiquetas_impressas (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  lote_id         INTEGER NOT NULL REFERENCES lotes_impressao (id),
  loja_id         INTEGER NOT NULL,
  produto_id      INTEGER NOT NULL,
  versao          TEXT NOT NULL,
  modelo          TEXT NOT NULL,
  preco_varejo    REAL,
  preco_oferta    REAL,
  preco_atacado   REAL,
  qtd_min_atacado REAL,
  impresso_em     TEXT NOT NULL,
  limpo_em        TEXT,
  limpeza_id      INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS etiqueta_ativa_unica
  ON etiquetas_impressas (loja_id, produto_id, versao) WHERE limpo_em IS NULL;

CREATE TABLE IF NOT EXISTS limpezas_fila (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  limpo_em  TEXT NOT NULL,
  registros INTEGER NOT NULL
);
`;

export async function openDatabase(file) {
  let DatabaseSync;
  // O SQLite embutido ainda é marcado como "experimental" no Node 22; esconde só esse aviso.
  const emitWarning = process.emitWarning;
  process.emitWarning = (warning, ...rest) => {
    if (String(warning?.message ?? warning).includes("SQLite")) return;
    emitWarning.call(process, warning, ...rest);
  };
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {
    throw new Error(
      `Este Node (${process.version}) não tem o banco SQLite embutido. `
      + "Atualize para o Node 22.13 ou mais novo (nodejs.org) para usar o módulo de etiquetas.",
    );
  } finally {
    process.emitWarning = emitWarning;
  }
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  return new LabelDatabase(new DatabaseSync(file));
}

export class LabelDatabase {
  constructor(db) {
    this.db = db;
    db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = DELETE;");
    db.exec(SCHEMA);
  }

  transaction(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // ---------- produtos (cache de descrição, unidade e EAN) ----------

  upsertProducts(products, now) {
    const statement = this.db.prepare(`
      INSERT INTO produtos (produto_id, descricao, descricao_reduzida, unidade, ean, atualizado_em)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (produto_id) DO UPDATE SET
        descricao = excluded.descricao,
        descricao_reduzida = excluded.descricao_reduzida,
        unidade = excluded.unidade,
        ean = COALESCE(excluded.ean, produtos.ean),
        atualizado_em = excluded.atualizado_em`);
    this.transaction(() => {
      for (const p of products) {
        statement.run(p.productId, p.description ?? null, p.shortDescription ?? null, p.unit ?? null, p.barcode ?? null, now);
      }
    });
  }

  getProducts(ids) {
    const map = new Map();
    const statement = this.db.prepare("SELECT * FROM produtos WHERE produto_id = ?");
    for (const id of ids) {
      const row = statement.get(id);
      if (row) {
        map.set(id, {
          productId: row.produto_id,
          description: row.descricao ?? "",
          shortDescription: row.descricao_reduzida ?? "",
          unit: row.unidade ?? "",
          barcode: row.ean ?? null,
        });
      }
    }
    return map;
  }

  // ---------- histórico de preços ----------

  recordVersions(versions, now) {
    const statement = this.db.prepare(`
      INSERT INTO historico_precos (
        loja_id, produto_id, versao, preco_varejo, preco_oferta, preco_atacado, qtd_min_atacado,
        preco_oferta_atacado, data_reajuste_varejo, data_reajuste_atacado, primeira_vez_visto, ultima_vez_visto)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (loja_id, produto_id, versao) DO UPDATE SET ultima_vez_visto = excluded.ultima_vez_visto`);
    const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);
    this.transaction(() => {
      for (const v of versions) {
        statement.run(
          v.storeId, v.productId, v.version,
          num(v.raw.precoVenda1), num(v.raw.precoOferta1), num(v.raw.precoVenda2),
          num(v.raw.quantidadeMinimaPreco2), num(v.raw.precoOferta2),
          v.raw.dataUltimoReajustePreco1 ?? null, v.raw.dataUltimoReajustePreco2 ?? null,
          now, now,
        );
      }
    });
  }

  versionCounts(storeId, ids) {
    const statement = this.db.prepare(
      "SELECT COUNT(*) AS total FROM historico_precos WHERE loja_id = ? AND produto_id = ?",
    );
    return new Map(ids.map((id) => [id, Number(statement.get(storeId, id).total)]));
  }

  productHistory(storeId, productId) {
    return this.db.prepare(`
      SELECT h.*, (
        SELECT MAX(e.impresso_em) FROM etiquetas_impressas e
        WHERE e.loja_id = h.loja_id AND e.produto_id = h.produto_id AND e.versao = h.versao
      ) AS ultima_impressao
      FROM historico_precos h
      WHERE h.loja_id = ? AND h.produto_id = ?
      ORDER BY h.primeira_vez_visto DESC, h.id DESC`).all(storeId, productId);
  }

  // ---------- fila de controle ----------

  activePrint(storeId, productId, version) {
    return this.db.prepare(`
      SELECT impresso_em, lote_id FROM etiquetas_impressas
      WHERE loja_id = ? AND produto_id = ? AND versao = ? AND limpo_em IS NULL`).get(storeId, productId, version) ?? null;
  }

  listPrinted(storeId, { limit = 500 } = {}) {
    const rows = this.db.prepare(`
      SELECT e.*, p.descricao, p.ean, l.origem
      FROM etiquetas_impressas e
      LEFT JOIN produtos p ON p.produto_id = e.produto_id
      LEFT JOIN lotes_impressao l ON l.id = e.lote_id
      WHERE e.loja_id = ? AND e.limpo_em IS NULL
      ORDER BY e.impresso_em DESC, e.id DESC
      LIMIT ?`).all(storeId, limit);
    const total = Number(this.db.prepare(
      "SELECT COUNT(*) AS total FROM etiquetas_impressas WHERE loja_id = ? AND limpo_em IS NULL",
    ).get(storeId).total);
    return { total, rows };
  }

  clearControl(storeId, now) {
    return this.transaction(() => {
      const { total } = this.db.prepare(
        "SELECT COUNT(*) AS total FROM etiquetas_impressas WHERE loja_id = ? AND limpo_em IS NULL",
      ).get(storeId);
      const { lastInsertRowid } = this.db.prepare(
        "INSERT INTO limpezas_fila (limpo_em, registros) VALUES (?, ?)",
      ).run(now, Number(total));
      this.db.prepare(
        "UPDATE etiquetas_impressas SET limpo_em = ?, limpeza_id = ? WHERE loja_id = ? AND limpo_em IS NULL",
      ).run(now, Number(lastInsertRowid), storeId);
      return Number(total);
    });
  }

  // ---------- lotes de impressão ----------

  findJobByRequest(requestId) {
    return this.db.prepare("SELECT * FROM lotes_impressao WHERE pedido_id = ?").get(requestId) ?? null;
  }

  createJob({ requestId, origin, queue, quantity }, now) {
    const { lastInsertRowid } = this.db.prepare(`
      INSERT INTO lotes_impressao (pedido_id, origem, fila, status, quantidade, solicitado_em)
      VALUES (?, ?, ?, 'enviando', ?, ?)`).run(requestId ?? null, origin, queue ?? null, quantity, now);
    return Number(lastInsertRowid);
  }

  // Só depois que a impressora aceitou os dados: grava as etiquetas como
  // impressas e fecha o lote, tudo junto.
  completeJob(jobId, storeId, labels, result, now) {
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO etiquetas_impressas (
        lote_id, loja_id, produto_id, versao, modelo, preco_varejo, preco_oferta, preco_atacado,
        qtd_min_atacado, impresso_em)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this.transaction(() => {
      for (const label of labels) {
        insert.run(
          jobId, storeId, label.productId, label.version, label.model, label.retailPrice ?? null,
          label.offerPrice ?? null, label.wholesalePrice ?? null, label.minQuantity ?? null, now,
        );
      }
      this.db.prepare(
        "UPDATE lotes_impressao SET status = 'concluido', concluido_em = ?, resultado = ? WHERE id = ?",
      ).run(now, JSON.stringify(result), jobId);
    });
  }

  failJob(jobId, message, now) {
    this.db.prepare(
      "UPDATE lotes_impressao SET status = 'falhou', concluido_em = ?, erro = ? WHERE id = ?",
    ).run(now, message, jobId);
  }

  // Lotes que ficaram "enviando" porque o servidor caiu no meio: não se sabe se
  // saíram, então não entram como impressos (melhor reimprimir que faltar etiqueta).
  markInterruptedJobs(now) {
    return Number(this.db.prepare(
      "UPDATE lotes_impressao SET status = 'interrompido', concluido_em = ? WHERE status = 'enviando'",
    ).run(now).changes);
  }

  recentJobs(limit = 20) {
    return this.db.prepare("SELECT * FROM lotes_impressao ORDER BY id DESC LIMIT ?").all(limit);
  }

  close() {
    this.db.close();
  }
}
