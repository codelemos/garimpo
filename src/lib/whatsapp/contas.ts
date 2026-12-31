import "server-only";

import { tr } from "@/lib/i18n";
import type { ContaWhatsapp } from "@/generated/prisma/client";
import { provedor } from "@/lib/catalogo";
import { ativo, integracao, type ConfigConversa, type Valores } from "@/lib/config";
import { cifrar, decifrar } from "@/lib/cripto";
import { db } from "@/lib/db";
import { inicioDoDia } from "@/lib/regras";
import type { Travas } from "@/lib/travas";
import { baileys, estadosBaileys, removerSessaoBaileys } from "@/lib/whatsapp/baileys";
import type { ClienteWhatsapp, Situacao } from "@/lib/whatsapp/contrato";
import { evolution } from "@/lib/whatsapp/evolution";

export type ConfigContaEvolution = { instancia?: string; url?: string; apiKey?: string };

/** Diz se o provedor de WhatsApp suporta múltiplos números/instâncias com rotação. */
export function provedorSuportaMultiplas(provedorId: string | null | undefined): boolean {
  if (!provedorId) return false;
  return Boolean(provedor("whatsapp", provedorId)?.multiplasContas);
}

/** Selo discreto da conta para a tela de Conversas (ex.: "Chip 1 · ••4321"). */
export function rotuloConta(c: { nome: string; numero?: string | null }): string {
  const d = c.numero?.replace(/\D/g, "") ?? "";
  return d.length >= 4 ? `${c.nome} · ••${d.slice(-4)}` : c.nome;
}

function lerJsonConfig(s: string | null | undefined): ConfigContaEvolution {
  if (!s) return {};
  try {
    return JSON.parse(s) as ConfigContaEvolution;
  } catch {
    return {};
  }
}

/** Cria a conta padrão (se ainda não existir) e vincula leads/envios legados a ela. */
export async function garantirContaPadrao(provedorId: string): Promise<ContaWhatsapp | null> {
  if (!provedorSuportaMultiplas(provedorId)) return null;
  const existente = await db.contaWhatsapp.findFirst({ where: { provedor: provedorId }, orderBy: { criadoEm: "asc" } });
  if (existente) return existente;

  let conta: ContaWhatsapp;
  if (provedorId === "baileys") {
    conta = await db.contaWhatsapp.upsert({
      where: { id: "padrao" },
      update: {},
      create: { id: "padrao", provedor: "baileys", nome: "Principal", config: "{}", ativa: true },
    });
  } else {
    const v = await integracao("whatsapp", provedorId);
    const instancia = String(v?.instancia ?? "").trim();
    if (!instancia) return null;
    conta = await db.contaWhatsapp.create({
      data: {
        provedor: provedorId,
        nome: instancia,
        config: JSON.stringify({ instancia }),
        ativa: true,
      },
    });
  }

  // Migração de dados legados: quem já recebeu mensagem fica travado na conta padrão.
  const enviados = await db.evento.findMany({
    where: { tipo: "MENSAGEM_ENVIADA", whatsappContaId: null },
    select: { negocioId: true },
    distinct: ["negocioId"],
  });
  const negocioIds = enviados.map((e) => e.negocioId);
  if (negocioIds.length) {
    await db.negocio.updateMany({ where: { id: { in: negocioIds }, whatsappContaId: null }, data: { whatsappContaId: conta.id } });
  }
  await db.evento.updateMany({ where: { tipo: "MENSAGEM_ENVIADA", whatsappContaId: null }, data: { whatsappContaId: conta.id } });
  return conta;
}

export async function listarContas(provedorId?: string | null): Promise<ContaWhatsapp[]> {
  const pid = provedorId ?? (await ativo("whatsapp"))?.id ?? null;
  if (!pid || !provedorSuportaMultiplas(pid)) return [];
  await garantirContaPadrao(pid);
  return db.contaWhatsapp.findMany({ where: { provedor: pid }, orderBy: { criadoEm: "asc" } });
}

export async function obterConta(id: string): Promise<ContaWhatsapp | null> {
  return db.contaWhatsapp.findUnique({ where: { id } });
}

export async function criarConta(provedorId: string, dados: { nome: string; instancia?: string; url?: string; apiKey?: string }): Promise<ContaWhatsapp> {
  if (!provedorSuportaMultiplas(provedorId)) throw new Error(tr("Este provedor não suporta múltiplos números."));
  const nome = dados.nome.trim().slice(0, 60);
  if (!nome) throw new Error(tr("Dê um nome para identificar este número."));
  const cfg: ConfigContaEvolution = {};
  if (provedorId === "evolution") {
    const instancia = dados.instancia?.trim();
    if (!instancia) throw new Error(tr("Informe o nome da instância na Evolution API."));
    cfg.instancia = instancia;
    if (dados.url?.trim()) cfg.url = dados.url.trim().replace(/\/+$/, "");
    if (dados.apiKey?.trim()) cfg.apiKey = await cifrar(dados.apiKey.trim());
  }
  return db.contaWhatsapp.create({
    data: { provedor: provedorId, nome, config: JSON.stringify(cfg), ativa: true },
  });
}

export async function atualizarConta(id: string, dados: { nome?: string; ativa?: boolean }) {
  const data: { nome?: string; ativa?: boolean } = {};
  if (dados.nome !== undefined) data.nome = dados.nome.trim().slice(0, 60);
  if (dados.ativa !== undefined) data.ativa = dados.ativa;
  return db.contaWhatsapp.update({ where: { id }, data });
}

export async function alternarConta(id: string, ativa: boolean) {
  return db.contaWhatsapp.update({ where: { id }, data: { ativa } });
}

export async function removerConta(id: string) {
  const conta = await db.contaWhatsapp.findUnique({ where: { id } });
  if (!conta) return false;
  if (conta.provedor === "baileys") {
    const v = await integracao("whatsapp", "baileys");
    if (v) await removerSessaoBaileys(v, conta.id);
  }
  // Negocio.whatsappContaId é mantido de propósito: impede que outro número chame um lead já contatado.
  await db.contaWhatsapp.delete({ where: { id } });
  return true;
}

/** Valores finais mesclados (base do provedor + override da conta) para Evolution API. */
export async function valoresEvolutionDaConta(conta: ContaWhatsapp): Promise<Valores | null> {
  const base = (await integracao("whatsapp", "evolution")) ?? {};
  const extra = lerJsonConfig(conta.config);
  const url = extra.url || (typeof base.url === "string" ? base.url : "");
  const instancia = extra.instancia || (typeof base.instancia === "string" ? base.instancia : "");
  const apiKey = extra.apiKey ? ((await decifrar(extra.apiKey)) ?? "") : (typeof base.apiKey === "string" ? base.apiKey : "");
  if (!url || !instancia) return null;
  return { ...base, url, instancia, apiKey };
}

/** Instancia o ClienteWhatsapp exato da conta informada. */
export async function clienteDaConta(contaId: string): Promise<ClienteWhatsapp | null> {
  const conta = await db.contaWhatsapp.findUnique({ where: { id: contaId } });
  if (!conta) return null;
  if (conta.provedor === "baileys") {
    const v = await integracao("whatsapp", "baileys");
    return v ? baileys(v, conta.id) : null;
  }
  if (conta.provedor === "evolution") {
    const v = await valoresEvolutionDaConta(conta);
    return v ? evolution(v) : null;
  }
  return null;
}

/** Resolve o contaId a partir do nome da instância no webhook da Evolution. */
export async function contaEvolutionPorInstancia(instancia: string | null | undefined, contaIdQuery?: string | null): Promise<ContaWhatsapp | null> {
  if (contaIdQuery) {
    const direta = await db.contaWhatsapp.findFirst({ where: { id: contaIdQuery, provedor: "evolution" } });
    if (direta) return direta;
  }
  await garantirContaPadrao("evolution");
  const contas = await db.contaWhatsapp.findMany({ where: { provedor: "evolution" }, orderBy: { criadoEm: "asc" } });
  if (instancia) {
    const achada = contas.find((c) => lerJsonConfig(c.config).instancia === instancia);
    if (achada) return achada;
  }
  return contas.length === 1 ? contas[0] : null;
}

export type SituacaoConta = {
  conta: ContaWhatsapp;
  rotulo: string;
  situacao: Situacao;
  hoje: number;
};

/** Lista todas as contas do provedor ativo com estado de conexão e envios de hoje. */
export async function situacoesContas(provedorId?: string | null): Promise<SituacaoConta[]> {
  const pid = provedorId ?? (await ativo("whatsapp"))?.id ?? null;
  if (!pid || !provedorSuportaMultiplas(pid)) return [];
  const contas = await listarContas(pid);
  if (!contas.length) return [];

  const inicio = inicioDoDia();
  const contagens = await db.evento.groupBy({
    by: ["whatsappContaId"],
    where: { tipo: "MENSAGEM_ENVIADA", porAgente: true, criadoEm: { gte: inicio }, whatsappContaId: { in: contas.map((c) => c.id) } },
    _count: { _all: true },
  });
  const porConta = new Map(contagens.map((g) => [g.whatsappContaId, g._count._all]));

  let mapaBaileys: { versao: number; contas: Record<string, Omit<Situacao, "provedor">> } | { erro: string } | null = null;
  if (pid === "baileys") {
    const v = await integracao("whatsapp", "baileys");
    if (v) mapaBaileys = await estadosBaileys(v);
  }

  const resultados = await Promise.all(
    contas.map(async (conta): Promise<SituacaoConta> => {
      let situacao: Situacao;
      if (pid === "baileys") {
        if (!mapaBaileys) {
          situacao = { provedor: "baileys", estado: "sem_configuracao", qr: null, numero: null };
        } else if ("erro" in mapaBaileys) {
          situacao = { provedor: "baileys", estado: "fora_do_ar", qr: null, numero: null, detalhe: mapaBaileys.erro };
        } else {
          const s = mapaBaileys.contas[conta.id];
          situacao = s ? { provedor: "baileys", ...s, velho: mapaBaileys.versao < 5 } : { provedor: "baileys", estado: "desconectado", qr: null, numero: null, velho: mapaBaileys.versao < 5 };
        }
      } else {
        const cli = await clienteDaConta(conta.id);
        situacao = cli ? await cli.situacao() : { provedor: pid, estado: "sem_configuracao", qr: null, numero: null };
      }

      if (situacao.estado === "conectado" && situacao.numero && situacao.numero !== conta.numero) {
        await db.contaWhatsapp.update({ where: { id: conta.id }, data: { numero: situacao.numero } }).catch(() => null);
        conta.numero = situacao.numero;
      }

      return { conta, rotulo: rotuloConta(conta), situacao, hoje: porConta.get(conta.id) ?? 0 };
    }),
  );

  return resultados;
}

export type EscolhaConta =
  | { ok: true; conta: ContaWhatsapp; cliente: ClienteWhatsapp; situacao: Situacao; hoje: number }
  | { ok: false; motivo: "sem_provedor" | "desconectado" | "limite_diario" | "espacamento" | "aquecendo"; mensagem: string; liberaEm?: string | null };

/**
 * Escolhe a conta para iniciar uma conversa (1º contato) em provedores multi-conta:
 * filtra ativas + conectadas + dentro do limite diário + aquecedor + espaçamento,
 * e prioriza quem menos enviou hoje e há mais tempo está ociosa.
 */
export async function escolherContaParaPrimeiroContato(opts: {
  manual: boolean;
  espacar: boolean;
  travas: Travas;
  config: ConfigConversa;
  agora?: Date;
}): Promise<EscolhaConta> {
  const agora = opts.agora ?? new Date();
  const lista = await situacoesContas();
  const ativas = lista.filter((x) => x.conta.ativa);
  if (!ativas.length) return { ok: false, motivo: "sem_provedor", mensagem: tr("Nenhum número de WhatsApp ativo. Cadastre em Conexões → WhatsApp.") };

  const conectadas = ativas.filter((x) => x.situacao.estado === "conectado");
  if (!conectadas.length) return { ok: false, motivo: "desconectado", mensagem: tr("Nenhum número de WhatsApp conectado.") };

  const elegiveis: SituacaoConta[] = [];
  let algumAquecendo: string | null = null;
  let menorLiberaEm: Date | null = null;
  let algumLimite = false;

  const { lerAquecimentoConta, situacaoAquecimento, motivoAquecendo } = await import("@/lib/aquecimento");

  for (const item of conectadas) {
    if (!opts.manual && opts.travas.limiteDia.ligado && item.hoje >= opts.config.limiteDia) {
      algumLimite = true;
      continue;
    }
    if (opts.travas.aquecimento.ligado) {
      const aqCfg = await lerAquecimentoConta(item.conta.id);
      if (aqCfg.ligado) {
        const aq = await situacaoAquecimento(aqCfg, agora, item.conta.id);
        if (aq.restam <= 0) {
          algumAquecendo ??= `${rotuloConta(item.conta)}: ${motivoAquecendo(aq)}`;
          continue;
        }
      }
    }
    if (opts.espacar && opts.travas.espacamento.ligado && item.conta.proximoEnvioEm && item.conta.proximoEnvioEm > agora) {
      if (!menorLiberaEm || item.conta.proximoEnvioEm < menorLiberaEm) menorLiberaEm = item.conta.proximoEnvioEm;
      continue;
    }
    elegiveis.push(item);
  }

  if (!elegiveis.length) {
    if (menorLiberaEm) {
      return { ok: false, motivo: "espacamento", mensagem: tr("Espaçamento entre primeiras mensagens: aguarde."), liberaEm: menorLiberaEm.toISOString() };
    }
    if (algumAquecendo) {
      return { ok: false, motivo: "aquecendo", mensagem: algumAquecendo };
    }
    if (algumLimite) {
      return { ok: false, motivo: "limite_diario", mensagem: tr("Limite de {0} envios por dia atingido em todos os números conectados.", opts.config.limiteDia) };
    }
    return { ok: false, motivo: "desconectado", mensagem: tr("Nenhum número disponível para envio agora.") };
  }

  elegiveis.sort((a, b) => {
    if (a.hoje !== b.hoje) return a.hoje - b.hoje;
    const ua = a.conta.ultimoEnvioEm?.getTime() ?? 0;
    const ub = b.conta.ultimoEnvioEm?.getTime() ?? 0;
    if (ua !== ub) return ua - ub;
    return a.conta.criadoEm.getTime() - b.conta.criadoEm.getTime();
  });

  const escolhida = elegiveis[0];
  const cliente = await clienteDaConta(escolhida.conta.id);
  if (!cliente) return { ok: false, motivo: "sem_provedor", mensagem: tr("Não foi possível carregar o número escolhido.") };
  return { ok: true, conta: escolhida.conta, cliente, situacao: escolhida.situacao, hoje: escolhida.hoje };
}

/** Instância da Evolution exportada só para facilitar o uso em webhooks. */
export const instanciaEvolutionDaConta = (conta: ContaWhatsapp) => lerJsonConfig(conta.config).instancia ?? null;
