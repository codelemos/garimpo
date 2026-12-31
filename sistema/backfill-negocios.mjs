#!/usr/bin/env node
/**
 * Backfill local dos negócios da esteira a partir da memória do Rastro (Achado)
 * e extração de @instagram quando Negocio.site aponta para instagram.com.
 *
 * Uso: node sistema/backfill-negocios.mjs
 *      (ou no Docker: docker compose exec sistema node sistema/backfill-negocios.mjs)
 *
 * Seguro para rodar várias vezes: nunca apaga dado preenchido nem reduz avaliações.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(raiz);
try { process.loadEnvFile(); } catch { /* sem .env */ }

const url = process.env.DATABASE_URL?.trim() || "file:./dados/garimpo.db";
const REDES = /(^|\.)(instagram\.com|wa\.me|whatsapp\.com|facebook\.com|fb\.com|fb\.me|m\.facebook\.com|linktr\.ee|bio\.link|beacons\.ai|carrd\.co|taplink\.cc|linkr\.bio|campsite\.bio|lnk\.bio|msha\.ke|allmylinks\.com|tiktok\.com|youtube\.com|youtu\.be|ifood\.com\.br|anota\.ai|cardapio\.ai|goomer\.app|menudino\.com|ola\.click|pedir\.to|canva\.site|sites\.google\.com|business\.site|wixsite\.com|wordpress\.com|blogspot\.com)$/i;
const INSTAGRAM_RESERVADOS = new Set(["p", "reel", "reels", "stories", "explore", "accounts", "tv", "direct", "about", "developer"]);

function normalizarUrl(bruto) {
  const limpo = (bruto ?? "").trim();
  if (!limpo) return null;
  const candidato = /^https?:\/\//i.test(limpo) ? limpo : /^[a-z0-9-]+(\.[a-z0-9-]+)+/i.test(limpo) ? `https://${limpo}` : null;
  if (!candidato) return null;
  try {
    const u = new URL(candidato);
    return u.protocol === "http:" || u.protocol === "https:" ? u : null;
  } catch {
    return null;
  }
}

function temSiteProprio(site) {
  const u = normalizarUrl(site);
  if (!u) return false;
  return !REDES.test(u.hostname.replace(/^www\./i, ""));
}

function extrairInstagram(site) {
  const u = normalizarUrl(site);
  if (!u) return null;
  if (!/(^|\.)instagram\.com$/i.test(u.hostname.replace(/^www\./i, ""))) return null;
  const seg = u.pathname.split("/").filter(Boolean)[0];
  if (seg && !INSTAGRAM_RESERVADOS.has(seg.toLowerCase())) {
    const limpo = seg.replace(/^@/, "").replace(/[^a-zA-Z0-9._]/g, "");
    if (limpo) return `@${limpo}`;
  }
  return u.href;
}

function calcularPatch(atual, a) {
  const patch = {};
  const maisAv = a.avaliacoes !== null && a.avaliacoes !== undefined && (atual.avaliacoes === null || a.avaliacoes > atual.avaliacoes);
  if (maisAv) patch.avaliacoes = a.avaliacoes;
  if (a.nota !== null && a.nota !== undefined && (atual.nota === null || maisAv)) patch.nota = a.nota;
  if (a.site && (!atual.site || (!temSiteProprio(atual.site) && temSiteProprio(a.site)))) patch.site = a.site;
  const ig = a.instagram || extrairInstagram(a.site) || extrairInstagram(atual.site);
  if (!atual.instagram && ig) patch.instagram = ig;
  if (!atual.foto && a.foto) patch.foto = a.foto;
  if (!atual.endereco && a.endereco) patch.endereco = a.endereco;
  if (!atual.categoria && a.categoria) patch.categoria = a.categoria;
  if (!atual.telefone && a.telefone) patch.telefone = a.telefone;
  if (!atual.cidade && a.cidade) patch.cidade = a.cidade;
  if (a.linkMaps && (!atual.linkMaps || (!atual.linkMaps.includes("/maps/place/") && a.linkMaps.includes("/maps/place/")))) patch.linkMaps = a.linkMaps;
  if (a.placeId && (!atual.placeId || (atual.placeId.startsWith("osm:") && !a.placeId.startsWith("osm:")))) patch.placeId = a.placeId;
  return patch;
}

async function rodarSqlite() {
  const { default: Database } = await import("better-sqlite3");
  const db = new Database(url.replace(/^file:/, ""));
  try {
    const achados = db.prepare(`SELECT * FROM "Achado" WHERE "negocioId" IS NOT NULL`).all();
    const selNeg = db.prepare(`SELECT "id","avaliacoes","nota","site","instagram","foto","endereco","categoria","telefone","cidade","linkMaps","placeId" FROM "Negocio" WHERE "id" = ?`);
    let atualizadosAchado = 0;

    for (const a of achados) {
      const atual = selNeg.get(a.negocioId);
      if (!atual) continue;
      const patch = calcularPatch(atual, a);
      const chaves = Object.keys(patch);
      if (!chaves.length) continue;
      const sets = chaves.map((k) => `"${k}" = ?`).join(", ");
      db.prepare(`UPDATE "Negocio" SET ${sets} WHERE "id" = ?`).run(...chaves.map((k) => patch[k]), atual.id);
      atualizadosAchado++;
    }

    const semIg = db.prepare(`SELECT "id","site" FROM "Negocio" WHERE "instagram" IS NULL AND "site" IS NOT NULL`).all();
    const updIg = db.prepare(`UPDATE "Negocio" SET "instagram" = ? WHERE "id" = ?`);
    let atualizadosIg = 0;
    for (const n of semIg) {
      const ig = extrairInstagram(n.site);
      if (!ig) continue;
      updIg.run(ig, n.id);
      atualizadosIg++;
    }
    return { achados: achados.length, atualizadosAchado, atualizadosIg };
  } finally {
    db.close();
  }
}

async function rodarPostgres() {
  const { default: pg } = await import("pg");
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    const { rows: achados } = await c.query(`SELECT * FROM "Achado" WHERE "negocioId" IS NOT NULL`);
    let atualizadosAchado = 0;

    for (const a of achados) {
      const { rows } = await c.query(
        `SELECT "id","avaliacoes","nota","site","instagram","foto","endereco","categoria","telefone","cidade","linkMaps","placeId" FROM "Negocio" WHERE "id" = $1`,
        [a.negocioId],
      );
      const atual = rows[0];
      if (!atual) continue;
      const patch = calcularPatch(atual, a);
      const chaves = Object.keys(patch);
      if (!chaves.length) continue;
      const sets = chaves.map((k, i) => `"${k}" = $${i + 1}`).join(", ");
      await c.query(`UPDATE "Negocio" SET ${sets} WHERE "id" = $${chaves.length + 1}`, [...chaves.map((k) => patch[k]), atual.id]);
      atualizadosAchado++;
    }

    const { rows: semIg } = await c.query(`SELECT "id","site" FROM "Negocio" WHERE "instagram" IS NULL AND "site" IS NOT NULL`);
    let atualizadosIg = 0;
    for (const n of semIg) {
      const ig = extrairInstagram(n.site);
      if (!ig) continue;
      await c.query(`UPDATE "Negocio" SET "instagram" = $1 WHERE "id" = $2`, [ig, n.id]);
      atualizadosIg++;
    }
    return { achados: achados.length, atualizadosAchado, atualizadosIg };
  } finally {
    await c.end();
  }
}

const r = url.startsWith("file:") ? await rodarSqlite() : await rodarPostgres();
console.log(`Backfill concluído: ${r.achados} achados verificados, ${r.atualizadosAchado} negócios enriquecidos via Achado, ${r.atualizadosIg} instagrams extraídos de site.`);
