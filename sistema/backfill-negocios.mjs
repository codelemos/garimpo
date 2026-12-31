/**
 * Backfill local dos negócios da esteira a partir da memória do Rastro (Achado)
 * e extração de @instagram quando Negocio.site aponta para instagram.com.
 *
 * Uso: node sistema/backfill-negocios.mjs
 * Seguro para rodar várias vezes: nunca apaga dado preenchido nem reduz avaliações.
 */
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../src/generated/prisma/client.js";

try { process.loadEnvFile(); } catch { /* sem .env */ }

const url = process.env.DATABASE_URL?.trim() || "file:./dados/garimpo.db";
const db = url.startsWith("file:")
  ? new PrismaClient({ adapter: new PrismaBetterSqlite3({ url }) })
  : new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });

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

async function main() {
  const achados = await db.achado.findMany({ where: { negocioId: { not: null } } });
  let atualizadosAchado = 0;

  for (const a of achados) {
    if (!a.negocioId) continue;
    const atual = await db.negocio.findUnique({
      where: { id: a.negocioId },
      select: {
        id: true, avaliacoes: true, nota: true, site: true, instagram: true, foto: true,
        endereco: true, categoria: true, telefone: true, cidade: true, linkMaps: true, placeId: true,
      },
    });
    if (!atual) continue;

    const patch = {};
    const maisAv = a.avaliacoes !== null && (atual.avaliacoes === null || a.avaliacoes > atual.avaliacoes);
    if (maisAv) patch.avaliacoes = a.avaliacoes;
    if (a.nota !== null && (atual.nota === null || maisAv)) patch.nota = a.nota;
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

    if (Object.keys(patch).length) {
      await db.negocio.update({ where: { id: atual.id }, data: patch });
      atualizadosAchado++;
    }
  }

  // Extrai @instagram também para negócios com URL de Instagram em `site` sem Achado vinculado
  const semIg = await db.negocio.findMany({ where: { instagram: null, site: { not: null } }, select: { id: true, site: true } });
  let atualizadosIg = 0;
  for (const n of semIg) {
    const ig = extrairInstagram(n.site);
    if (!ig) continue;
    await db.negocio.update({ where: { id: n.id }, data: { instagram: ig } });
    atualizadosIg++;
  }

  console.log(`Backfill concluído: ${achados.length} achados verificados, ${atualizadosAchado} negócios enriquecidos via Achado, ${atualizadosIg} instagrams extraídos de site.`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => db.$disconnect());
