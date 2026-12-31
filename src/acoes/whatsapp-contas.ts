"use server";

import { revalidatePath } from "next/cache";

import type { Resultado } from "@/components/cliente";
import { tr } from "@/lib/i18n";
import { exigirUsuario } from "@/lib/sessao";
import { alternarConta, clienteDaConta, criarConta, provedorSuportaMultiplas, removerConta } from "@/lib/whatsapp/contas";

const falha = (e: unknown): Resultado => ({ ok: false, mensagem: e instanceof Error ? e.message : String(e) });

function revalidar() {
  revalidatePath("/conexoes");
  revalidatePath("/conversas");
  revalidatePath("/travas");
  revalidatePath("/aquecedor");
}

export async function adicionarContaWhatsapp(provedorId: string, _: Resultado, f: FormData): Promise<Resultado> {
  await exigirUsuario();
  if (!provedorSuportaMultiplas(provedorId)) {
    return { ok: false, mensagem: tr("Este provedor não suporta múltiplos números.") };
  }
  try {
    await criarConta(provedorId, {
      nome: String(f.get("nome") ?? ""),
      instancia: String(f.get("instancia") ?? "") || undefined,
      url: String(f.get("url") ?? "") || undefined,
      apiKey: String(f.get("apiKey") ?? "") || undefined,
    });
    revalidar();
    return { ok: true, mensagem: tr("Número adicionado.") };
  } catch (e) {
    return falha(e);
  }
}

export async function alternarContaWhatsapp(contaId: string, ativa: boolean) {
  await exigirUsuario();
  await alternarConta(contaId, ativa);
  revalidar();
}

export async function removerContaWhatsapp(contaId: string) {
  await exigirUsuario();
  await removerConta(contaId);
  revalidar();
}

export async function conectarContaWhatsapp(contaId: string): Promise<Resultado> {
  await exigirUsuario();
  const c = await clienteDaConta(contaId);
  if (!c) return { ok: false, mensagem: tr("Número não encontrado.") };
  if (!c.conectar) return { ok: true, mensagem: tr("Este provedor não usa QR code.") };
  try {
    await c.conectar();
    revalidar();
    return { ok: true };
  } catch (e) {
    return falha(e);
  }
}

export async function desconectarContaWhatsapp(contaId: string) {
  await exigirUsuario();
  const c = await clienteDaConta(contaId);
  await c?.desconectar?.().catch(() => null);
  revalidar();
}
