/**
 * WhatsApp do Garimpo — serviço local multi-sessão (127.0.0.1 por padrão; WHATSAPP_HOST=0.0.0.0 no Docker).
 *
 * - Suporta múltiplas sessões Baileys simultâneas, salvas em disco (.sessao/<contaId>/).
 * - Cada requisição HTTP escolhe a conta pelo cabeçalho x-whatsapp-conta (ou ?conta=); sem ele, usa "padrao".
 * - Sessão legada na raiz de .sessao/ é migrada automaticamente para .sessao/padrao/ ao subir.
 * - A Garimpo fala com ele por HTTP com o cabeçalho x-whatsapp-token (= WHATSAPP_TOKEN).
 * - Só recebe e envia: avisa a Garimpo do que chega (POST /api/whatsapp/baileys…) levando contaId, e
 *   faz o que a Garimpo mandar (POST /enviar, /reagir…). Sem banco aqui.
 */
import http from "node:http";
import path from "node:path";
import fs from "node:fs/promises";
import { timingSafeEqual } from "node:crypto";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  getBinaryNodeChild,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  isJidStatusBroadcast,
  jidNormalizedUser,
  proto,
  useMultiFileAuthState,
  USyncQuery,
  USyncUser,
  type AnyMessageContent,
  type BinaryNode,
  type Contact,
  type WACallEvent,
  type WAMessage,
  type WASocket,
} from "@whiskeysockets/baileys";
import pino from "pino";
import QRCode from "qrcode";
import { z } from "zod";

import { conversasDoPacote, type ConversaAntiga } from "./historico";
import { arquivoDa, contextoDe, copiaEmHd, lerMensagem, MAX_TEXTO, SO_NO_CELULAR } from "./leitor";

try { process.loadEnvFile(); } catch { /* sem .env: usa só o ambiente do processo */ }

const HOST = process.env.WHATSAPP_HOST || "127.0.0.1";
const PORT = Number(process.env.WHATSAPP_PORT) || 4320;
const TOKEN = process.env.WHATSAPP_TOKEN || "";
const APP_URL = (process.env.APP_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");
const SESSAO_DIR = path.resolve(process.cwd(), ".sessao");
const MAX_BODY_BYTES = 20_000;
/** Voz, foto, vídeo e documento vão em base64. */
const MAX_ARQUIVO_BYTES = 30_000_000;
const CONTA_PADRAO = "padrao";
const CONTA_RE = /^[a-zA-Z0-9_-]{1,64}$/;

type Estado = "desconectado" | "aguardando_qr" | "reconectando" | "conectado";

const log = pino({ level: "silent" });
// A biblioteca de criptografia imprime a sessão inteira, com as chaves: do que ela escreve, só o texto passa.
for (const n of ["info", "warn"] as const) {
  const original = console[n].bind(console);
  console[n] = (...a: unknown[]) => original(...a.filter((x) => typeof x !== "object" || x instanceof Error));
}

let desligando = false;
/** O painel renova a cada 40 s. */
const ACOMPANHA_MS = Number(process.env.WHATSAPP_ACOMPANHA_MS) || 70_000;
const ESPERA_CHAVE = Number(process.env.WHATSAPP_ESPERA_MS) || 45_000;
/** Sobe quando o painel passa a depender de algo novo daqui (ver VERSAO_SERVICO no painel). */
const VERSAO = 5;

const dorme = (ms: number) => new Promise((r) => setTimeout(r, ms));
const digitos = (s: string) => s.replace(/\D/g, "");

type Sessao = {
  id: string;
  dir: string;
  sock: WASocket | null;
  estado: Estado;
  qr: string | null;
  numero: string | null;
  iniciando: boolean;
  tentativas: number;
  trazidas: Set<string>;
  lotesNaFila: number;
  filaHistorico: Promise<unknown>;
  filaMidia: Promise<unknown>;
  filaPresenca: Promise<unknown>;
  fimDaLigacao: Map<string, string>;
  telefones: Map<string, string>;
  enviados: Set<string>;
  esperando: Map<string, ReturnType<typeof setTimeout>>;
  online: WASocket | null;
  onlineAte: number;
  relogioOnline: ReturnType<typeof setTimeout> | undefined;
  acompanhadas: Set<string>;
};

const sessoes = new Map<string, Sessao>();

function sessaoDe(contaId: string): Sessao {
  const id = CONTA_RE.test(contaId) ? contaId : CONTA_PADRAO;
  let s = sessoes.get(id);
  if (!s) {
    s = {
      id,
      dir: path.join(SESSAO_DIR, id),
      sock: null,
      estado: "desconectado",
      qr: null,
      numero: null,
      iniciando: false,
      tentativas: 0,
      trazidas: new Set(),
      lotesNaFila: 0,
      filaHistorico: Promise.resolve(),
      filaMidia: Promise.resolve(),
      filaPresenca: Promise.resolve(),
      fimDaLigacao: new Map(),
      telefones: new Map(),
      enviados: new Set(),
      esperando: new Map(),
      online: null,
      onlineAte: 0,
      relogioOnline: undefined,
      acompanhadas: new Set(),
    };
    sessoes.set(id, s);
  }
  return s;
}

const resumoSessao = (s: Sessao) => ({
  estado: s.estado,
  qr: s.qr,
  numero: s.numero,
  historico: { conversas: s.trazidas.size, chegando: s.lotesNaFila > 0 },
});

function contaDoPedido(req: http.IncomingMessage, url: URL): string {
  const header = req.headers["x-whatsapp-conta"];
  const raw = (typeof header === "string" && header.trim()) || url.searchParams.get("conta")?.trim() || CONTA_PADRAO;
  if (!CONTA_RE.test(raw)) throw new HttpError(400, { motivo: "conta_invalida" });
  return raw;
}

// ---------------------------------------------------------------------------
// Sessão
// ---------------------------------------------------------------------------

async function temSessaoSalva(dir: string) {
  try { await fs.access(path.join(dir, "creds.json")); return true; } catch { return false; }
}

/** Migra uma sessão antiga (salva direto em .sessao/) para .sessao/padrao/. */
async function migrarSessaoLegada() {
  if (!(await temSessaoSalva(SESSAO_DIR))) return;
  const destino = path.join(SESSAO_DIR, CONTA_PADRAO);
  if (await temSessaoSalva(destino)) return;
  await fs.mkdir(destino, { recursive: true });
  for (const entrada of await fs.readdir(SESSAO_DIR, { withFileTypes: true })) {
    if (entrada.isDirectory()) continue;
    await fs.rename(path.join(SESSAO_DIR, entrada.name), path.join(destino, entrada.name));
  }
  console.log(`[whatsapp] sessão legada migrada para .sessao/${CONTA_PADRAO}/`);
}

async function limparSessao(dir: string) {
  try {
    for (const nome of await fs.readdir(dir)) await fs.rm(path.join(dir, nome), { recursive: true, force: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error("[whatsapp] não consegui limpar a sessão salva:", e);
  }
}

async function conectar(sessao: Sessao) {
  if (sessao.iniciando || (sessao.sock && sessao.estado !== "desconectado")) return;
  sessao.iniciando = true;
  try {
    await fs.mkdir(sessao.dir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(sessao.dir);
    const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
    const s = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: log,
      browser: Browsers.macOS("Garimpo"),
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });
    sessao.sock = s;
    sessao.online = null;
    sessao.acompanhadas.clear();
    if (sessao.estado === "desconectado") sessao.estado = "reconectando";

    s.ev.on("creds.update", saveCreds);

    s.ev.on("connection.update", async (u) => {
      if (sessao.sock !== s) return;
      if (u.qr) {
        sessao.estado = "aguardando_qr";
        sessao.qr = await QRCode.toDataURL(u.qr, { margin: 1, width: 320 }).catch(() => null);
      }
      if (u.connection === "open") {
        sessao.estado = "conectado";
        sessao.qr = null;
        sessao.tentativas = 0;
        sessao.numero = s.user?.id ? digitos(s.user.id.split(":")[0]!.split("@")[0]!) : null;
        console.log(`[whatsapp:${sessao.id}] conectado como ${sessao.numero ?? "?"}`);
      }
      if (u.connection === "close") {
        const codigo = (u.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
        sessao.sock = null;
        if (codigo === DisconnectReason.loggedOut || codigo === DisconnectReason.badSession) {
          console.log(`[whatsapp:${sessao.id}] sessão encerrada no celular; apagando sessão salva`);
          await limparSessao(sessao.dir);
          sessao.estado = "desconectado";
          sessao.qr = null;
          sessao.numero = null;
          return;
        }
        if (desligando) return;
        // QR expirado sem leitura: volta para desconectado e espera alguém pedir de novo.
        if (sessao.estado === "aguardando_qr" && codigo === DisconnectReason.timedOut) {
          sessao.estado = "desconectado";
          sessao.qr = null;
          return;
        }
        if (!sessoes.has(sessao.id)) return;
        sessao.estado = "reconectando";
        sessao.tentativas += 1;
        const espera = Math.min(60_000, 2_000 * 2 ** Math.min(sessao.tentativas, 5));
        console.log(`[whatsapp:${sessao.id}] caiu (código ${codigo ?? "?"}); reconectando em ${Math.round(espera / 1000)} s`);
        setTimeout(() => { if (sessoes.has(sessao.id)) void conectar(sessao); }, espera);
      }
    });

    s.ev.on("messaging-history.set", (p) => {
      const conversas = conversasDoPacote(p, sessao.telefones, (m) => { const l = ler(m); return l && { ...l, ...extrasDa(sessao, m) }; });
      levarHistorico(sessao, { conversas, nomes: nomesDe(sessao, p.contacts) });
      levarMidias(sessao, s, p.messages, conversas);
    });
    s.ev.on("lid-mapping.update", (m) => { sessao.telefones.set(jidNormalizedUser(m.lid), digitos(m.pn.split("@")[0]!.split(":")[0]!)); });
    s.ev.on("contacts.upsert", (cs) => levarHistorico(sessao, { conversas: [], nomes: nomesDe(sessao, cs) }));

    s.ev.on("messages.upsert", ({ messages, type }) => {
      if (type !== "notify" && type !== "append") return;
      for (const m of messages) void repassar(sessao, s, m);
    });
    s.ev.on("presence.update", ({ id, presences }) => { const p = Object.values(presences)[0]; if (p && pessoa(id)) void presencaMudou(sessao, s, id, p); });
    s.ev.on("messages.reaction", (rs) => {
      for (const r of rs) if (r.key.id && pessoa(r.key.remoteJid)) void mudou(sessao, { id: r.key.id, tipo: "reacao", emoji: r.reaction.text ?? "", deMim: Boolean(r.reaction.key?.fromMe) });
    });
    s.ev.on("messages.update", (us) => {
      for (const u of us) {
        if (!u.key.id || !pessoa(u.key.remoteJid)) continue;
        const editada = u.update.message?.editedMessage?.message;
        if (u.update.messageStubType === proto.WebMessageInfo.StubType.REVOKE) void mudou(sessao, { id: u.key.id, tipo: "apagada" });
        else if (editada) {
          const texto = lerMensagem(editada)?.texto;
          if (texto) void mudou(sessao, { id: u.key.id, tipo: "edicao", texto: texto.slice(0, MAX_TEXTO) });
        } else if (u.key.fromMe && u.update.status != null) {
          const entrega = ({ 0: "FALHOU", 2: "ENVIADA", 3: "ENTREGUE", 4: "LIDA", 5: "LIDA" } as Record<number, string>)[u.update.status];
          if (entrega) void mudou(sessao, { id: u.key.id, tipo: "entrega", entrega });
        }
      }
    });
    // O aviso de fim traz o motivo (atendeu ou recusou no celular), mas o Baileys não repassa.
    s.ws.on("CB:call", (no: BinaryNode) => {
      const fim = getBinaryNodeChild(no, "terminate");
      if (fim?.attrs["call-id"] && fim.attrs.reason) sessao.fimDaLigacao.set(fim.attrs["call-id"], fim.attrs.reason);
      if (sessao.fimDaLigacao.size > 200) sessao.fimDaLigacao.delete(sessao.fimDaLigacao.keys().next().value!);
    });
    s.ev.on("call", (cs) => { for (const c of cs) void ligou(sessao, s, c); });
    // Visualização única e algumas mensagens de empresa não chegam em aparelho conectado: o WhatsApp só avisa que existem.
    s.ws.on("CB:message", (no: BinaryNode) => {
      const falta = getBinaryNodeChild(no, "unavailable")?.attrs.type ?? "";
      if (!/view_once|hosted|bot/.test(falta) || !pessoa(no.attrs.from) || !no.attrs.id) return;
      const deMim = Boolean(no.attrs.recipient);
      void soAviso(sessao, s, /view_once/.test(falta), { remoteJid: deMim ? no.attrs.recipient : no.attrs.from, remoteJidAlt: no.attrs.sender_pn, fromMe: deMim, id: no.attrs.id }, no.attrs.notify ?? null, Number(no.attrs.t ?? 0));
    });
  } finally {
    sessao.iniciando = false;
  }
}

async function desconectar(sessao: Sessao) {
  const s = sessao.sock;
  sessao.sock = null;
  sessao.estado = "desconectado";
  sessao.qr = null;
  sessao.numero = null;
  sessao.trazidas = new Set();
  sessao.telefones.clear();
  clearTimeout(sessao.relogioOnline);
  sessao.online = null;
  sessao.acompanhadas.clear();
  if (s) await s.logout().catch(() => s.end(undefined));
  await limparSessao(sessao.dir);
}

async function remover(sessao: Sessao) {
  sessoes.delete(sessao.id);
  await desconectar(sessao);
  await fs.rm(sessao.dir, { recursive: true, force: true }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Mensagens que chegam → Garimpo
// ---------------------------------------------------------------------------

/** Conversa de gente: grupo, status, canal e lista de transmissão ficam de fora. */
const pessoa = (jid?: string | null): jid is string => !!jid && !isJidGroup(jid) && !isJidBroadcast(jid) && !isJidStatusBroadcast(jid) && !isJidNewsletter(jid);

const mudou = (sessao: Sessao, corpo: Record<string, unknown>) => avisarApp(sessao.id, "/api/whatsapp/baileys/mudou", corpo, 3);

// ---------------------------------------------------------------------------
// Presença: digitando, gravando, online
// ---------------------------------------------------------------------------

const PRESENCA: Record<string, string> = { available: "online", unavailable: "offline", composing: "digitando", recording: "gravando", paused: "online" };
/** Na ordem em que aconteceu e sem insistir: presença atrasada não serve. */
async function presencaMudou(sessao: Sessao, s: WASocket, id: string, p: { lastKnownPresence: string; lastSeen?: number | null }) {
  sessao.filaPresenca = sessao.filaPresenca.then(async () => {
    const jid = jidNormalizedUser(id);
    const mapa = s.signalRepository.lidMapping;
    const outro = await (jid.endsWith("@lid") ? mapa.getPNForLID(jid) : mapa.getLIDForPN(jid)).catch(() => null);
    await avisarApp(sessao.id, "/api/whatsapp/baileys/mudou", { presenca: { destinos: [jid, ...(outro ? [jidNormalizedUser(outro)] : [])], estado: PRESENCA[p.lastKnownPresence] ?? "offline", visto: p.lastSeen ? new Date(p.lastSeen * 1000).toISOString() : null } }, 1);
  });
}

/**
 * O WhatsApp só mostra quem digita para quem está online, e com um aparelho online o celular para
 * de apitar. Por isso é por pouco tempo: acabou o prazo, volta a offline.
 */
async function ficarOnline(sessao: Sessao, s: WASocket, ms: number) {
  sessao.onlineAte = Math.max(sessao.onlineAte, Date.now() + ms);
  clearTimeout(sessao.relogioOnline);
  sessao.relogioOnline = setTimeout(() => {
    sessao.acompanhadas.clear();
    if (sessao.online && sessao.online === sessao.sock) void sessao.online.sendPresenceUpdate("unavailable").catch(() => {});
    sessao.online = null;
  }, sessao.onlineAte - Date.now());
  if (sessao.online === s) return;
  sessao.online = s;
  await s.sendPresenceUpdate("available").catch(() => { sessao.online = null; });
}

/** Uma conversa aberta no painel: enquanto ele renovar, chega o que a pessoa está fazendo. */
async function acompanhar(sessao: Sessao, jid: string) {
  const s = ligado(sessao);
  await ficarOnline(sessao, s, ACOMPANHA_MS);
  if (sessao.acompanhadas.has(jid)) return;
  sessao.acompanhadas.add(jid);
  await s.presenceSubscribe(jid);
}

async function digitar(sessao: Sessao, jid: string, oque: "digitando" | "gravando" | "parou") {
  const s = ligado(sessao);
  if (oque !== "parou") await ficarOnline(sessao, s, 10_000);
  await s.sendPresenceUpdate(({ digitando: "composing", gravando: "recording", parou: "paused" } as const)[oque], jid);
}

/** Alguém ligando. O som não passa por aqui: dá para avisar e recusar. */
async function ligou(sessao: Sessao, s: WASocket, c: WACallEvent) {
  const estadoDa = ({ offer: c.offline ? "PERDIDA" : "TOCANDO", accept: "ATENDIDA", reject: "RECUSADA", timeout: "PERDIDA", terminate: "PERDIDA" } as Record<string, string>)[c.status];
  const motivo = sessao.fimDaLigacao.get(c.id) ?? "";
  const estadoFinal = c.status !== "terminate" ? estadoDa : /accept/.test(motivo) ? "ATENDIDA" : /reject|decline/.test(motivo) ? "RECUSADA" : estadoDa;
  const jid = jidNormalizedUser(c.chatId || c.from);
  if (!estadoDa || !pessoa(jid) || [s.user?.id, s.user?.lid].some((eu) => eu && jidNormalizedUser(eu) === jidNormalizedUser(c.from))) return;
  const telefone = c.callerPn ? digitos(c.callerPn.split("@")[0]!) : jid.endsWith("@lid") ? await telefoneDoLid(s, jid) : digitos(jid.split("@")[0]!);
  await avisarApp(sessao.id, "/api/whatsapp/baileys/mudou", { ligacao: { id: c.id, de: c.from, destino: jid, telefone, video: Boolean(c.isVideo), grupo: Boolean(c.isGroup), estado: estadoFinal, em: c.date.toISOString() } }, 3);
}

async function soAviso(sessao: Sessao, s: WASocket, vistaUnica: boolean, key: WAMessage["key"], nome: string | null, ts: number) {
  const jid = key.remoteJid!;
  await avisarApp(sessao.id, "/api/whatsapp/baileys", { id: key.id, jid: jidNormalizedUser(jid), telefone: await telefoneDo(s, { key } as WAMessage), deMim: Boolean(key.fromMe), nome, texto: vistaUnica ? "[visualização única]" : SO_NO_CELULAR, tipo: vistaUnica ? "vista_unica" : "desconhecida", vistaUnica, em: new Date(ts > 0 ? ts * 1000 : Date.now()).toISOString() });
}

/** Mensagem que esta responde, e se veio encaminhada. */
function extrasDa(sessao: Sessao, m: WAMessage) {
  const ctx = contextoDe(m.message);
  const eu = [sessao.sock?.user?.id, sessao.sock?.user?.lid];
  const citada = ctx?.stanzaId && ctx.quotedMessage ? { id: ctx.stanzaId as string, texto: (lerMensagem(ctx.quotedMessage)?.texto ?? "").slice(0, 300), deMim: eu.some((x) => x && ctx.participant && jidNormalizedUser(x) === jidNormalizedUser(ctx.participant)) } : null;
  return { citada, encaminhada: Boolean(ctx?.isForwarded) };
}

/** O que a mensagem diz. `isViewOnce` é a marca que o Baileys põe quando só o aviso chegou. */
const ler = (m: WAMessage) => ((m.key as { isViewOnce?: boolean }).isViewOnce ? { texto: "[visualização única]", tipo: "vista_unica" } : lerMensagem(m.message));

/** O código interno (@lid) vira número pelo mapa que o WhatsApp manda e o Baileys guarda na sessão. */
async function telefoneDoLid(s: WASocket, jid: string): Promise<string | null> {
  const pn = await s.signalRepository.lidMapping.getPNForLID(jid).catch(() => null);
  return pn ? digitos(pn.split("@")[0]!.split(":")[0]!) : null;
}

/** Telefone (só dígitos, com código do país) de quem está do outro lado. Conversa por @lid usa o PN alternativo. */
async function telefoneDo(s: WASocket, m: WAMessage): Promise<string | null> {
  const jid = m.key.remoteJid ?? "";
  if (jid.endsWith("@s.whatsapp.net")) return digitos(jid.split("@")[0]!);
  if (jid.endsWith("@lid")) {
    const alt = (m.key as { remoteJidAlt?: string }).remoteJidAlt;
    if (alt?.endsWith("@s.whatsapp.net")) return digitos(alt.split("@")[0]!);
    return telefoneDoLid(s, jid);
  }
  return null;
}

type Arquivo = NonNullable<ReturnType<typeof arquivoDa>>;
const MAX_MIDIA = 30_000_000;

async function baixar(s: WASocket, m: WAMessage, a: Arquivo): Promise<string | null> {
  if (a.tamanho > MAX_MIDIA) return null;
  const buf = (await downloadMediaMessage({ ...m, message: a.no }, "buffer", {}, { logger: log, reuploadRequest: s.updateMediaMessage })) as Buffer;
  return buf.length && buf.length <= MAX_MIDIA ? buf.toString("base64") : null;
}

/** Foto, vídeo e áudio das conversas antigas: depois dos textos, um por vez, do mais novo ao mais velho. */
function levarMidias(sessao: Sessao, s: WASocket, mensagens: WAMessage[], conversas: ConversaAntiga[]) {
  const valem = new Set(conversas.flatMap((c) => c.mensagens.map((m) => m.id)));
  const lista = mensagens.filter((m) => m.key?.id && valem.has(m.key.id)).flatMap((m): { m: WAMessage; a: Arquivo; de?: string }[] => { const a = arquivoDa(m.message); return a ? [{ m, a }] : []; });
  // A cópia em HD entra no lugar da versão leve da mesma foto.
  for (const m of mensagens) { const hd = copiaEmHd(m.message); if (hd && valem.has(hd.de)) lista.push({ m, a: hd.arquivo, de: hd.de }); }
  lista.sort((x, y) => Number(y.m.messageTimestamp ?? 0) - Number(x.m.messageTimestamp ?? 0));
  for (const { m, a, de } of lista.slice(0, 400)) {
    sessao.filaMidia = sessao.filaMidia.then(async () => {
      await sessao.filaHistorico;
      if (sessao.sock !== s) return;
      try {
        const base64 = await baixar(s, m, a);
        if (base64) await avisarApp(sessao.id, "/api/whatsapp/baileys/historico", { midia: { id: de ?? m.key.id, hd: !!de, tipo: a.tipo, mime: a.mime, base64 } }, 3);
      } catch (e) {
        console.error(`[whatsapp:${sessao.id}] ${a.tipo} antigo não baixou:`, e instanceof Error ? e.message : e);
      }
    });
  }
}

/** Foto de perfil no tamanho inteiro. null = não tem, ou só mostra para os contatos. */
async function foto(sessao: Sessao, jid: string): Promise<string | null> {
  const s = ligado(sessao);
  let url: string | undefined;
  try {
    url = (await s.profilePictureUrl(jid, "image", 10_000)) ?? (await s.profilePictureUrl(jid, "preview", 10_000));
  } catch (e) {
    const codigo = Number((e as { data?: unknown }).data ?? (e as { output?: { statusCode?: number } }).output?.statusCode);
    if ([401, 403, 404].includes(codigo)) return null;
    throw new HttpError(503, { motivo: "consulta_falhou" });
  }
  if (!url) return null;
  const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  await dorme(250);
  return r.ok ? Buffer.from(await r.arrayBuffer()).toString("base64") : null;
}

/** Conta comercial e selo: o WhatsApp responde o nome registrado e o nível ("high" é o selo de verificada). */
async function comercialDe(sessao: Sessao, jid: string): Promise<{ comercial: string | null; verificado: boolean }> {
  const nada = { comercial: null, verificado: false };
  const s = ligado(sessao);
  const telefone = jid.endsWith("@lid") ? await telefoneDoLid(s, jid) : digitos(jid.split("@")[0]!);
  if (!telefone) return nada;
  const consulta = new USyncQuery().withContext("interactive").withMode("query").withUser(new USyncUser().withId(`${telefone}@s.whatsapp.net`));
  consulta.protocols.push({
    name: "business",
    getQueryElement: () => ({ tag: "business", attrs: {}, content: [{ tag: "verified_name", attrs: {} }] }),
    getUserElement: () => null,
    parser: (no: BinaryNode) => {
      const v = getBinaryNodeChild(no, "verified_name");
      if (!v) return nada;
      const cert = v.content instanceof Uint8Array ? proto.VerifiedNameCertificate.decode(v.content) : null;
      const detalhes = cert?.details ? proto.VerifiedNameCertificate.Details.decode(cert.details) : null;
      return { comercial: detalhes?.verifiedName || "Conta comercial", verificado: v.attrs.verified_level === "high" };
    },
  });
  const r = await s.executeUSyncQuery(consulta).catch(() => { throw new HttpError(503, { motivo: "consulta_falhou" }); });
  return (r?.list[0]?.business as typeof nada | undefined) ?? nada;
}

/** O recado ("Disponível", frase…). null = não tem ou esconde. */
async function recadoDe(sessao: Sessao, jid: string): Promise<string | null> {
  const r = await sessao.sock?.fetchStatus(jid).catch(() => null);
  const s = (r?.[0] as { status?: { status?: string | null } } | undefined)?.status?.status;
  return s?.trim().slice(0, 300) || null;
}

/** Vai para a agenda do WhatsApp e, por ele, para a do celular. */
async function salvarContato(sessao: Sessao, jid: string, nome: string) {
  const s = ligado(sessao);
  const telefone = jid.endsWith("@lid") ? await telefoneDoLid(s, jid) : digitos(jid.split("@")[0]!);
  if (!telefone) throw new HttpError(422, { motivo: "sem_telefone" });
  const pnJid = `${telefone}@s.whatsapp.net`;
  const lidJid = jid.endsWith("@lid") ? jid : ((await s.signalRepository.lidMapping.getLIDForPN(pnJid).catch(() => null)) ?? undefined);
  await s.addOrEditContact(pnJid, { fullName: nome, firstName: nome.split(" ")[0], lidJid, saveOnPrimaryAddressbook: true });
}

async function repassar(sessao: Sessao, s: WASocket, m: WAMessage) {
  const jid = m.key.remoteJid;
  const id = m.key.id;
  if (!jid || !id) return;
  if (!pessoa(jid)) return;
  if (m.key.fromMe && sessao.enviados.has(id)) return;
  // Não abriu (falta a chave): o WhatsApp costuma mandar de novo. Se não mandar, a conversa mostra que existiu.
  if (!m.message && m.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT && !(m.key as { isViewOnce?: boolean }).isViewOnce) {
    clearTimeout(sessao.esperando.get(id));
    sessao.esperando.set(id, setTimeout(() => { sessao.esperando.delete(id); void soAviso(sessao, s, false, m.key, m.pushName ?? null, Number(m.messageTimestamp ?? 0)); }, ESPERA_CHAVE));
    return;
  }
  const hd = copiaEmHd(m.message);
  if (hd) {
    const base64 = await baixar(s, m, hd.arquivo).catch((e) => { console.error(`[whatsapp:${sessao.id}] a versão em HD não baixou:`, e instanceof Error ? e.message : e); return null; });
    if (base64) await avisarApp(sessao.id, "/api/whatsapp/baileys/historico", { midia: { id: hd.de, hd: true, tipo: hd.arquivo.tipo, mime: hd.arquivo.mime, base64 } }, 3);
    return;
  }
  const conteudo = ler(m);
  if (!conteudo) return;
  clearTimeout(sessao.esperando.get(id));
  sessao.esperando.delete(id);
  if (conteudo.tipo === "desconhecida") console.warn(`[whatsapp:${sessao.id}] tipo de mensagem novo: ${Object.keys(m.message ?? {}).join(", ")}`);
  const telefone = await telefoneDo(s, m);
  const ts = Number(m.messageTimestamp ?? 0);
  const arquivo = conteudo.tipo === "vista_unica" ? null : arquivoDa(m.message);
  let base64: string | null = null;
  if (arquivo) base64 = await baixar(s, m, arquivo).catch((e) => { console.error(`[whatsapp:${sessao.id}] não consegui baixar (${arquivo.tipo}):`, e instanceof Error ? e.message : e); return null; });
  await avisarApp(sessao.id, "/api/whatsapp/baileys", {
    id,
    jid: jidNormalizedUser(jid),
    telefone,
    deMim: Boolean(m.key.fromMe),
    nome: m.pushName ?? null,
    texto: conteudo.texto.slice(0, MAX_TEXTO),
    tipo: conteudo.tipo,
    cartao: "cartao" in conteudo ? conteudo.cartao : undefined,
    vistaUnica: conteudo.tipo === "vista_unica",
    ...extrasDa(sessao, m),
    audio: base64 && arquivo?.tipo === "audio" ? { base64, mimetype: arquivo.mime } : null,
    midia: base64 && arquivo && arquivo.tipo !== "audio" ? { base64, tipo: arquivo.tipo, mime: arquivo.mime } : null,
    em: ts > 0 ? new Date(ts * 1000).toISOString() : new Date().toISOString(),
  });
}

type NomeDe = { jid: string; telefone: string | null; nome: string; agenda: boolean };

function nomesDe(sessao: Sessao, contatos: Contact[]): NomeDe[] {
  return contatos.flatMap((c) => {
    const nome = c.name || c.verifiedName || c.notify;
    if (!c.id || !nome || isJidGroup(c.id)) return [];
    const jid = jidNormalizedUser(c.id);
    return [{ jid, telefone: jid.endsWith("@lid") ? (c.phoneNumber ? digitos(c.phoneNumber.split("@")[0]!) : (sessao.telefones.get(jid) ?? null)) : digitos(jid.split("@")[0]!), nome, agenda: !!c.name }];
  });
}

/** Um lote por vez e na ordem: o Garimpo grava com calma e os nomes chegam depois das conversas. */
function levarHistorico(sessao: Sessao, { conversas, nomes }: { conversas: ConversaAntiga[]; nomes: NomeDe[] }) {
  const completar = async (itens: { jid: string; telefone: string | null }[]) => {
    for (const x of itens) if (!x.telefone && sessao.sock && x.jid.endsWith("@lid")) x.telefone = await telefoneDoLid(sessao.sock, x.jid);
  };
  const mandar = (corpo: { conversas?: ConversaAntiga[]; nomes?: NomeDe[] }, depois?: () => void) => {
    sessao.lotesNaFila += 1;
    sessao.filaHistorico = sessao.filaHistorico.then(async () => {
      await completar([...(corpo.conversas ?? []), ...(corpo.nomes ?? [])]);
      if (await avisarApp(sessao.id, "/api/whatsapp/baileys/historico", corpo)) depois?.();
      sessao.lotesNaFila -= 1;
    });
  };
  for (let i = 0; i < conversas.length; ) {
    const lote = [conversas[i++]!];
    for (let n = lote[0]!.mensagens.length; lote.length < 25 && i < conversas.length && n + conversas[i]!.mensagens.length <= 1500; ) {
      n += conversas[i]!.mensagens.length;
      lote.push(conversas[i++]!);
    }
    mandar({ conversas: lote }, () => { for (const c of lote) sessao.trazidas.add(c.telefone ?? c.jid); });
  }
  for (let i = 0; i < nomes.length; i += 500) mandar({ nomes: nomes.slice(i, i + 500) });
}

/** POST na Garimpo com o token e a conta; tenta de novo por até ~2 min se ela estiver fora. */
async function avisarApp(contaId: string, caminho: string, corpo: Record<string, unknown>, tentativasMax = 6) {
  const payload = JSON.stringify({ ...corpo, contaId });
  for (let i = 0; i < tentativasMax; i++) {
    try {
      const r = await fetch(`${APP_URL}${caminho}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-whatsapp-token": TOKEN, "x-whatsapp-conta": contaId },
        body: payload,
        signal: AbortSignal.timeout(60_000),
      });
      if (r.ok || (r.status >= 400 && r.status < 500)) return r.ok;
    } catch { /* Garimpo fora do ar: tenta de novo */ }
    if (i + 1 < tentativasMax) await dorme(2_000 * 2 ** i);
  }
  if (tentativasMax > 1) console.error(`[whatsapp:${contaId}] não consegui avisar a Garimpo (${caminho})`);
  return false;
}

// ---------------------------------------------------------------------------
// Envio
// ---------------------------------------------------------------------------

/** Variantes de um número: com e sem o nono dígito (BR), 1 (MX) ou 9 (AR). */
function variantes(telefone: string): string[] {
  const d = digitos(telefone).replace(/^0+/, "");
  if (!/^\d{8,15}$/.test(d)) return [];
  const com9 = d.match(/^55(\d{2})9(\d{8})$/);
  if (com9) return [d, `55${com9[1]}${com9[2]}`];
  const sem9 = d.match(/^55(\d{2})([6-9]\d{7})$/);
  if (sem9) return [d, `55${sem9[1]}9${sem9[2]}`];
  const mx = d.match(/^521?(\d{10})$/);
  if (mx) return [...new Set([d, `52${mx[1]}`, `521${mx[1]}`])];
  const ar = d.match(/^549?(\d{10})$/);
  if (ar) return [...new Set([d, `549${ar[1]}`, `54${ar[1]}`])];
  return [d];
}

async function verificar(sessao: Sessao, telefone: string): Promise<{ jid: string } | null> {
  const s = ligado(sessao);
  for (const v of variantes(telefone)) {
    const r = await s.onWhatsApp(v).catch(() => { throw new HttpError(503, { motivo: "consulta_falhou" }); });
    const achado = r?.find((x) => x.exists);
    if (achado) return { jid: achado.jid };
  }
  return null;
}

type Extras = { citar?: { id: string; deMim: boolean; texto: string } | null; encaminhada?: boolean };

async function mandar(sessao: Sessao, s: WASocket, jid: string, conteudo: AnyMessageContent, x: Extras = {}) {
  const r = await s.sendMessage(
    jid,
    (x.encaminhada ? { ...conteudo, contextInfo: { isForwarded: true, forwardingScore: 1 } } : conteudo) as AnyMessageContent,
    x.citar ? { quoted: { key: { remoteJid: jid, id: x.citar.id, fromMe: x.citar.deMim }, message: { conversation: x.citar.texto || " " } } as WAMessage } : {},
  );
  const id = r?.key.id;
  if (!id) throw new HttpError(502, { motivo: "envio_sem_id" });
  sessao.enviados.add(id);
  if (sessao.enviados.size > 5_000) sessao.enviados.delete(sessao.enviados.values().next().value!);
  return { id, jid: r.key.remoteJid ?? jid, em: new Date().toISOString() };
}

const ligado = (sessao: Sessao) => {
  if (!sessao.sock || sessao.estado !== "conectado") throw new HttpError(409, { motivo: "desconectado" });
  return sessao.sock;
};

async function enviarMidia(sessao: Sessao, d: z.infer<typeof midiaSchema>) {
  const s = ligado(sessao);
  const dados = Buffer.from(d.base64, "base64");
  const caption = d.legenda || undefined;
  const conteudo: AnyMessageContent = d.tipo === "imagem" ? { image: dados, caption, mimetype: d.mimetype } : d.tipo === "video" ? { video: dados, caption, mimetype: d.mimetype } : { document: dados, caption, mimetype: d.mimetype, fileName: d.nome };
  return mandar(sessao, s, d.jid, conteudo, d);
}

async function enviar(sessao: Sessao, jid: string, texto: string, x: Extras) {
  const s = ligado(sessao);
  await digitar(sessao, jid, "digitando").catch(() => {});
  await dorme(Math.min(8_000, 2_000 + texto.length * 40));
  await s.sendPresenceUpdate("paused", jid).catch(() => {});
  return mandar(sessao, s, jid, { text: texto }, x);
}

async function entrarNoGrupo(sessao: Sessao, codigo: string): Promise<{ resultado: "entrou" | "ja_estava" | "aguardando" }> {
  const s = ligado(sessao);
  try {
    return { resultado: (await s.groupAcceptInvite(codigo)) ? "entrou" : "aguardando" };
  } catch (e) {
    const status = (e as { output?: { statusCode?: number }; data?: unknown }).data ?? (e as { output?: { statusCode?: number } }).output?.statusCode;
    if (Number(status) === 409) return { resultado: "ja_estava" };
    console.error(`[whatsapp:${sessao.id}] não entrou no grupo:`, e instanceof Error ? e.message : e);
    throw new HttpError(422, { motivo: "convite_recusado" });
  }
}

async function enviarAudio(sessao: Sessao, jid: string, base64: string, mimetype: string, x: Extras) {
  const s = ligado(sessao);
  const audio = Buffer.from(base64, "base64");
  await digitar(sessao, jid, "gravando").catch(() => {});
  await dorme(Math.min(9_000, 2_500 + audio.length / 4));
  await s.sendPresenceUpdate("paused", jid).catch(() => {});
  return mandar(sessao, s, jid, { audio, mimetype: mimetype.includes("ogg") ? "audio/ogg; codecs=opus" : mimetype, ptt: true }, x);
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

class HttpError extends Error {
  constructor(public readonly status: number, public readonly body: Record<string, unknown>) { super(String(body.motivo ?? status)); }
}

function responder(res: http.ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(payload), "cache-control": "no-store" });
  res.end(payload);
}

function autorizado(req: http.IncomingMessage) {
  const dado = req.headers["x-whatsapp-token"];
  if (!TOKEN || typeof dado !== "string") return false;
  const a = Buffer.from(dado);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function lerJson(req: http.IncomingMessage, limite = MAX_BODY_BYTES): Promise<unknown> {
  const partes: Buffer[] = [];
  let tamanho = 0;
  for await (const p of req) {
    tamanho += (p as Buffer).length;
    if (tamanho > limite) throw new HttpError(413, { motivo: "corpo_grande_demais" });
    partes.push(p as Buffer);
  }
  try { return JSON.parse(Buffer.concat(partes).toString("utf8") || "{}"); }
  catch { throw new HttpError(400, { motivo: "json_invalido" }); }
}

function validar<T>(schema: z.ZodType<T>, dado: unknown): T {
  const r = schema.safeParse(dado);
  if (!r.success) throw new HttpError(400, { motivo: "parametros_invalidos", erros: r.error.issues.map((i) => i.message) });
  return r.data;
}

const verificarSchema = z.object({ telefone: z.string().trim().min(8).max(20) });
const jidSchema = z.string().regex(/^\d+@(s\.whatsapp\.net|lid)$/);
const idSchema = z.string().min(1).max(120);
const extras = { citar: z.object({ id: idSchema, deMim: z.boolean(), texto: z.string().max(4000) }).nullish(), encaminhada: z.boolean().optional() };
const enviarSchema = z.object({ jid: jidSchema, texto: z.string().trim().min(1).max(4000), ...extras });
const midiaSchema = z.object({ jid: jidSchema, tipo: z.enum(["imagem", "video", "documento"]), base64: z.string().min(4), mimetype: z.string().max(200), nome: z.string().max(200), legenda: z.string().max(4000), ...extras });
const refSchema = z.object({ jid: jidSchema, id: idSchema, deMim: z.boolean() });
const reagirSchema = refSchema.extend({ emoji: z.string().max(16) });
const editarSchema = refSchema.extend({ texto: z.string().trim().min(1).max(4000) });
const lidasSchema = z.object({ jid: jidSchema, ids: z.array(idSchema).min(1).max(100) });
const recusarSchema = z.object({ id: idSchema, de: z.string().regex(/^[\d:._-]+@(s\.whatsapp\.net|lid)$/) });
const grupoSchema = z.object({ codigo: z.string().regex(/^[A-Za-z0-9]{16,40}$/) });
const perfilSchema = z.object({ jid: jidSchema });
const contatoSchema = perfilSchema.extend({ nome: z.string().trim().min(1).max(80) });
const antigasSchema = z.object({ jid: jidSchema, id: z.string().max(120), deMim: z.boolean(), em: z.string().datetime(), quantas: z.number().int().min(1).max(50) });
const audioSchema = z.object({
  jid: jidSchema,
  base64: z.string().min(100),
  mimetype: z.string().default("audio/ogg; codecs=opus"),
  ...extras,
});

async function tratar(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url || "/", `http://${HOST}`);
  if (req.method === "GET" && url.pathname === "/saude") return responder(res, 200, { ok: true });
  if (!autorizado(req)) return responder(res, 401, { motivo: "nao_autorizado" });

  if (req.method === "GET" && url.pathname === "/estados") {
    const contas: Record<string, ReturnType<typeof resumoSessao>> = {};
    for (const [id, s] of sessoes) contas[id] = resumoSessao(s);
    return responder(res, 200, { versao: VERSAO, contas });
  }

  const sessao = sessaoDe(contaDoPedido(req, url));

  if (req.method === "GET" && url.pathname === "/estado") return responder(res, 200, { versao: VERSAO, ...resumoSessao(sessao) });
  if (req.method === "POST" && url.pathname === "/conectar") {
    await conectar(sessao);
    return responder(res, 200, resumoSessao(sessao));
  }
  if (req.method === "POST" && url.pathname === "/desconectar") {
    await desconectar(sessao);
    return responder(res, 200, resumoSessao(sessao));
  }
  if (req.method === "POST" && url.pathname === "/remover") {
    await remover(sessao);
    return responder(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/verificar") {
    const { telefone } = validar(verificarSchema, await lerJson(req));
    return responder(res, 200, { achado: await verificar(sessao, telefone) });
  }
  if (req.method === "POST" && url.pathname === "/enviar") {
    const { jid, texto, ...x } = validar(enviarSchema, await lerJson(req));
    return responder(res, 200, await enviar(sessao, jid, texto, x));
  }
  if (req.method === "POST" && url.pathname === "/enviar-midia") return responder(res, 200, await enviarMidia(sessao, validar(midiaSchema, await lerJson(req, MAX_ARQUIVO_BYTES))));
  if (req.method === "POST" && url.pathname === "/reagir") {
    const r = validar(reagirSchema, await lerJson(req));
    await ligado(sessao).sendMessage(r.jid, { react: { text: r.emoji, key: { remoteJid: r.jid, id: r.id, fromMe: r.deMim } } });
    return responder(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/editar") {
    const r = validar(editarSchema, await lerJson(req));
    await ligado(sessao).sendMessage(r.jid, { text: r.texto, edit: { remoteJid: r.jid, id: r.id, fromMe: r.deMim } });
    return responder(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/apagar") {
    const r = validar(refSchema, await lerJson(req));
    await ligado(sessao).sendMessage(r.jid, { delete: { remoteJid: r.jid, id: r.id, fromMe: r.deMim } });
    return responder(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/lidas") {
    const r = validar(lidasSchema, await lerJson(req));
    await ligado(sessao).readMessages(r.ids.map((id) => ({ remoteJid: r.jid, id, fromMe: false })));
    return responder(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/acompanhar") {
    await acompanhar(sessao, validar(perfilSchema, await lerJson(req)).jid);
    return responder(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/digitar") {
    const { jid, oque } = validar(perfilSchema.extend({ oque: z.enum(["digitando", "gravando", "parou"]) }), await lerJson(req));
    await digitar(sessao, jid, oque);
    return responder(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/recusar-ligacao") {
    const r = validar(recusarSchema, await lerJson(req));
    await ligado(sessao).rejectCall(r.id, r.de);
    return responder(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/entrar-grupo") {
    const { codigo } = validar(grupoSchema, await lerJson(req));
    return responder(res, 200, await entrarNoGrupo(sessao, codigo));
  }
  if (req.method === "POST" && url.pathname === "/perfil") {
    const { jid } = validar(perfilSchema, await lerJson(req));
    return responder(res, 200, { base64: await foto(sessao, jid), ...(await comercialDe(sessao, jid)), recado: await recadoDe(sessao, jid) });
  }
  if (req.method === "POST" && url.pathname === "/bloquear") {
    const { jid, bloquear } = validar(perfilSchema.extend({ bloquear: z.boolean() }), await lerJson(req));
    await ligado(sessao).updateBlockStatus(jid, bloquear ? "block" : "unblock");
    return responder(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/contato") {
    const { jid, nome } = validar(contatoSchema, await lerJson(req));
    await salvarContato(sessao, jid, nome);
    return responder(res, 200, { ok: true });
  }
  // O celular responde depois, por messaging-history.set.
  if (req.method === "POST" && url.pathname === "/antigas") {
    const r = validar(antigasSchema, await lerJson(req));
    await ligado(sessao).fetchMessageHistory(r.quantas, { remoteJid: r.jid, id: r.id, fromMe: r.deMim }, new Date(r.em).getTime());
    return responder(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/enviar-audio") {
    const { jid, base64, mimetype, ...x } = validar(audioSchema, await lerJson(req, MAX_ARQUIVO_BYTES));
    return responder(res, 200, await enviarAudio(sessao, jid, base64, mimetype, x));
  }
  return responder(res, 404, { motivo: "rota_inexistente" });
}

const server = http.createServer((req, res) => {
  tratar(req, res).catch((erro) => {
    if (erro instanceof HttpError) return responder(res, erro.status, erro.body);
    console.error("[whatsapp] erro:", erro);
    if (!res.headersSent) responder(res, 500, { motivo: "erro_interno" });
  });
});
server.headersTimeout = 30_000;

async function iniciarSessoesSalvas() {
  await migrarSessaoLegada();
  let entradas: import("node:fs").Dirent[] = [];
  try { entradas = await fs.readdir(SESSAO_DIR, { withFileTypes: true }); } catch { return; }
  for (const e of entradas) {
    if (!e.isDirectory() || !CONTA_RE.test(e.name)) continue;
    const s = sessaoDe(e.name);
    if (await temSessaoSalva(s.dir)) void conectar(s);
  }
}

server.listen(PORT, HOST, async () => {
  console.log(`[whatsapp] ouvindo em http://${HOST}:${PORT} · Garimpo em ${APP_URL}`);
  if (!TOKEN) console.warn("[whatsapp] WHATSAPP_TOKEN não definido: todas as rotas com token responderão 401.");
  await iniciarSessoesSalvas();
});

async function desligar() {
  desligando = true;
  server.close();
  for (const s of sessoes.values()) {
    clearTimeout(s.relogioOnline);
    s.sock?.end(undefined);
  }
  process.exit(0);
}
process.on("SIGINT", desligar);
process.on("SIGTERM", desligar);
