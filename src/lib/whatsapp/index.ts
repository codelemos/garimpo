import { tr } from "@/lib/i18n";
import "server-only";

import { ativo, integracao, type Valores } from "@/lib/config";
import { iguais } from "@/lib/cripto";
import { baileys } from "@/lib/whatsapp/baileys";
import type { ClienteWhatsapp, Situacao } from "@/lib/whatsapp/contrato";
import { evolution } from "@/lib/whatsapp/evolution";
import { meta } from "@/lib/whatsapp/meta";
import { zapi } from "@/lib/whatsapp/zapi";

export * from "@/lib/whatsapp/contrato";
export { WhatsappIndisponivel } from "@/lib/whatsapp/comum";
export { provedorSuportaMultiplas, rotuloConta, type SituacaoConta } from "@/lib/whatsapp/contas";

const FABRICAS: Record<string, (v: Valores) => ClienteWhatsapp> = { baileys, evolution, meta, zapi };

export function clienteDe(provedor: string, v: Valores): ClienteWhatsapp {
  const f = FABRICAS[provedor];
  if (!f) throw new Error(tr("Provedor de WhatsApp desconhecido: {0}", provedor));
  return f(v);
}

/** O cliente do provedor ligado em Conexões (ou da conta específica em provedores multi-conta); null se nenhum está ligado. */
export async function whatsapp(contaId?: string | null): Promise<ClienteWhatsapp | null> {
  const a = await ativo("whatsapp");
  if (!a) return null;
  const { provedorSuportaMultiplas, clienteDaConta, garantirContaPadrao } = await import("@/lib/whatsapp/contas");
  if (provedorSuportaMultiplas(a.id)) {
    if (contaId) return clienteDaConta(contaId);
    const padrao = await garantirContaPadrao(a.id);
    if (padrao) return clienteDaConta(padrao.id);
  }
  return FABRICAS[a.id]?.(a.valores) ?? null;
}

/** Chamada que veio do serviço servicos/whatsapp (cabeçalho x-whatsapp-token). */
export async function servicoAutorizado(req: Request) {
  const v = await integracao("whatsapp", "baileys");
  const token = String(v?.token ?? process.env.WHATSAPP_TOKEN ?? "");
  return !!token && iguais(req.headers.get("x-whatsapp-token") ?? "", token);
}

export async function situacaoWhatsapp(contaId?: string | null): Promise<Situacao> {
  const a = await ativo("whatsapp");
  if (!a) return { provedor: null, estado: "sem_configuracao", qr: null, numero: null };
  const { provedorSuportaMultiplas, clienteDaConta, situacoesContas } = await import("@/lib/whatsapp/contas");
  if (provedorSuportaMultiplas(a.id)) {
    if (contaId) {
      const c = await clienteDaConta(contaId);
      return c ? c.situacao() : { provedor: a.id, estado: "sem_configuracao", qr: null, numero: null };
    }
    const lista = await situacoesContas(a.id);
    if (lista.length === 1) return lista[0].situacao;
    if (lista.length > 1) {
      const conectadas = lista.filter((x) => x.situacao.estado === "conectado");
      if (conectadas.length) {
        return {
          ...conectadas[0].situacao,
          detalhe: tr("{0} de {1} números conectados", conectadas.length, lista.length),
        };
      }
      return {
        ...lista[0].situacao,
        detalhe: tr("0 de {0} números conectados", lista.length),
      };
    }
  }
  const c = FABRICAS[a.id]?.(a.valores) ?? null;
  if (!c) return { provedor: null, estado: "sem_configuracao", qr: null, numero: null };
  return c.situacao();
}
