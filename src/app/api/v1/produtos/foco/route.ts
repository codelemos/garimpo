import { z } from "zod";

import { corpo, erro, ok, rota } from "@/lib/api";
import { db } from "@/lib/db";
import { focar, produtoEmFoco } from "@/lib/produtos";

export const dynamic = "force-dynamic";

const esquema = z.object({
  produtoId: z.string().trim().min(1).max(60).optional(),
  id: z.string().trim().min(1).max(60).optional(),
  foco: z.string().trim().min(1).max(60).optional(),
});

const semFoto = ({ foto, ...p }: { foto: string | null; ramos: string } & Record<string, unknown>) => ({
  ...p,
  ramos: p.ramos.split("\n").filter(Boolean),
  temFoto: !!foto,
});

export const GET = rota(async () => {
  const p = await produtoEmFoco();
  return ok({ foco: p?.id ?? null, produto: p ? semFoto(p) : null });
});

const mudarFoco = rota(async (req) => {
  const d = await corpo(req, esquema);
  const produtoId = d.produtoId ?? d.id ?? d.foco;
  if (!produtoId) return erro(400, "parametros_invalidos", "Informe produtoId (ou id).");
  const produto = await db.produto.findUnique({ where: { id: produtoId } });
  if (!produto) return erro(404, "nao_encontrado", "Produto não existe.");
  if (!produto.ativo) return erro(409, "desligado", "Este produto está desligado.");
  await focar(produtoId);
  return ok({ foco: produtoId, produto: semFoto(produto) });
});

export const POST = mudarFoco;
export const PATCH = mudarFoco;
