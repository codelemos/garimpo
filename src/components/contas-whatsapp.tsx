import { Trash2 } from "lucide-react";

import { adicionarContaWhatsapp, alternarContaWhatsapp, conectarContaWhatsapp, desconectarContaWhatsapp, removerContaWhatsapp } from "@/acoes/whatsapp-contas";
import { Confirmar, Enviar, Form } from "@/components/cliente";
import { ConexaoWhatsapp } from "@/components/conexao-whatsapp";
import { Interruptor } from "@/components/interruptor";
import { Campo } from "@/components/ui";
import { tr } from "@/lib/i18n";
import { numeroLegivel } from "@/lib/telefone";
import type { SituacaoConta } from "@/lib/whatsapp/contas";

const NOME_ESTADO: Record<string, string> = {
  get sem_configuracao() { return tr("Sem configuração"); },
  get fora_do_ar() { return tr("Fora do ar"); },
  get desconectado() { return tr("Desconectado"); },
  get aguardando_qr() { return tr("Esperando QR"); },
  get reconectando() { return tr("Reconectando"); },
  get conectado() { return tr("Conectado"); },
};

export function ContasWhatsapp({
  provedorId,
  contas,
  limiteDia,
  webhookEvolution,
}: {
  provedorId: string;
  contas: SituacaoConta[];
  limiteDia: number;
  webhookEvolution?: string;
}) {
  const ehEvolution = provedorId === "evolution";

  return (
    <section className="caixa mt-6 flex flex-col gap-5 folga">
      <div>
        <h2 className="display text-[20px]">{tr("Números conectados (rotação)")}</h2>
        <p className="mt-1 text-[14px] text-tinta-2">
          {tr("No primeiro contato, o sistema escolhe automaticamente o número disponível com menos envios hoje. Depois, toda conversa com aquele lead fica fixa no mesmo número.")}
        </p>
      </div>

      {contas.length > 0 && (
        <ul className="flex flex-col gap-3">
          {contas.map(({ conta, situacao, hoje }) => {
            const conectado = situacao.estado === "conectado";
            const numeroTexto = situacao.numero ?? conta.numero;
            return (
              <li key={conta.id} className="rounded-[var(--raio)] border border-linha bg-fundo/50 p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="display text-[16px]">{conta.nome}</span>
                      <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[12px] font-medium ${conectado ? "bg-ok/15 text-ok" : "bg-rebaixo text-tinta-2"}`}>
                        <span className={`h-1.5 w-1.5 rounded-full ${conectado ? "bg-ok" : "bg-alerta"}`} />
                        {NOME_ESTADO[situacao.estado] ?? situacao.estado}
                      </span>
                      {!conta.ativa && (
                        <span className="rounded-full bg-rebaixo px-2 py-0.5 text-[12px] text-tinta-2">
                          {tr("Pausado na rotação")}
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-[13px] text-tinta-2 num">
                      {numeroTexto ? `${numeroLegivel(numeroTexto)} · ` : ""}
                      {tr("{0} de {1} envios hoje", hoje, limiteDia)}
                    </p>
                  </div>

                  <div className="flex items-center gap-2">
                    <Interruptor
                      ligado={conta.ativa}
                      acao={alternarContaWhatsapp.bind(null, conta.id, !conta.ativa)}
                      rotulo={conta.ativa ? tr("Pausar {0}", conta.nome) : tr("Ativar {0}", conta.nome)}
                    />
                    {conectado ? (
                      <form action={desconectarContaWhatsapp.bind(null, conta.id)}>
                        <button className="btn btn-linha btn-sm">{tr("Desconectar")}</button>
                      </form>
                    ) : situacao.estado !== "fora_do_ar" ? (
                      <Form acao={conectarContaWhatsapp.bind(null, conta.id)}>
                        <Enviar pendente={tr("Pedindo QR…")} className="btn btn-linha btn-sm">
                          {situacao.qr ? tr("Novo QR") : tr("Conectar / QR")}
                        </Enviar>
                      </Form>
                    ) : null}
                    <form action={removerContaWhatsapp.bind(null, conta.id)}>
                      <Confirmar
                        texto={tr("Remover {0}? Os leads já contatados por este número ficarão bloqueados para outros números até serem apagados.", conta.nome)}
                        className="btn btn-fantasma btn-sm text-erro"
                      >
                        <Trash2 className="h-4 w-4" aria-label={tr("Remover {0}", conta.nome)} />
                      </Confirmar>
                    </form>
                  </div>
                </div>

                {situacao.qr && (
                  <div className="mt-4">
                    <ConexaoWhatsapp
                      estado={situacao.estado}
                      qr={situacao.qr}
                      numero={numeroTexto ? numeroLegivel(numeroTexto) : null}
                      historico={situacao.historico}
                    >
                      <p className="text-[13px] text-tinta-2">{tr("Escaneie com o WhatsApp de {0}.", conta.nome)}</p>
                    </ConexaoWhatsapp>
                  </div>
                )}

                {ehEvolution && webhookEvolution && (
                  <p className="mt-3 text-[12px] text-tinta-2">
                    {tr("Webhook opcional desta instância:")}{" "}
                    <code className="select-all rounded bg-rebaixo px-1.5 py-0.5 text-[12px]">
                      {webhookEvolution}{webhookEvolution.includes("?") ? "&" : "?"}c={conta.id}
                    </code>
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <Form acao={adicionarContaWhatsapp.bind(null, provedorId)} className="border-t border-linha pt-5">
        <h3 className="display mb-3 text-[16px]">{tr("Adicionar número")}</h3>
        <div className="grid gap-3 sm:grid-cols-2">
          <Campo rotulo={tr("Apelido")} dica={tr("Ex.: Chip 1, Comercial, SP")}>
            <input name="nome" className="campo" placeholder={tr("Chip 2")} maxLength={60} required />
          </Campo>
          {ehEvolution && (
            <Campo rotulo={tr("Nome da instância")}>
              <input name="instancia" className="campo" placeholder="prospeccao-2" required />
            </Campo>
          )}
          {ehEvolution && (
            <Campo rotulo={tr("URL da Evolution (opcional)")} dica={tr("Vazio = usa a URL principal acima.")}>
              <input name="url" type="url" className="campo" placeholder="https://evolution.seudominio.com" />
            </Campo>
          )}
          {ehEvolution && (
            <Campo rotulo={tr("API key (opcional)")} dica={tr("Vazio = usa a API key principal acima.")}>
              <input name="apiKey" type="password" className="campo" autoComplete="off" />
            </Campo>
          )}
        </div>
        <div className="mt-4">
          <Enviar>{tr("Adicionar número")}</Enviar>
        </div>
      </Form>
    </section>
  );
}
