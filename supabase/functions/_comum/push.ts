// Envio de avisos (push), usado pelas funções "avisos" e "trakt".
// Pede entrega na hora (urgência alta), tenta de novo se o serviço falhar e anota o resultado em avisos_entregas.
import * as webpush from "jsr:@negrel/webpush@0.5.0";

/** `tipo` é o que a pessoa pode desligar no Perfil (perfis.avisos_desligados); sem tipo, sai sempre. */
export type Aviso = { tipo?: string; chave: string; titulo: string; corpo: string; url: string };
const TENTATIVAS = 3;

/** Manda um aviso para todos os aparelhos de uma pessoa. Devolve quantos serviços de push aceitaram. */
// deno-lint-ignore no-explicit-any
export async function enviarPara(banco: any, servidor: webpush.ApplicationServer, userId: string, aviso: Aviso): Promise<number> {
  if (aviso.tipo) {
    const { data: p } = await banco.from("perfis").select("avisos_desligados").eq("id", userId).maybeSingle();
    if (p?.avisos_desligados?.includes(aviso.tipo)) return 0;
  }
  const { data: aparelhos, error } = await banco.from("push_inscricoes").select("endpoint, chaves").eq("user_id", userId);
  if (error) throw new Error(`aparelhos: ${error.message}`);
  const anotar = (servico: string, situacao: string) =>
    banco.from("avisos_entregas").insert({ user_id: userId, chave: aviso.chave, servico, situacao });
  if (!aparelhos?.length) { await anotar("", "sem aparelho"); return 0; }
  let entregues = 0;
  for (const a of aparelhos) {
    let situacao = "";
    for (let n = 1; n <= TENTATIVAS; n++) {
      try {
        await servidor.subscribe({ endpoint: a.endpoint, keys: a.chaves })
          .pushTextMessage(JSON.stringify(aviso), { ttl: 86400, urgency: "high" as webpush.Urgency });
        situacao = "aceito";
        entregues++;
        break;
      } catch (erro) {
        const st = erro instanceof webpush.PushMessageError ? erro.response.status : 0;
        situacao = st ? `erro ${st}` : `erro ${String(erro).slice(0, 100)}`;
        if (st === 404 || st === 410) { // desinstalou o app ou tirou a permissão: sai da lista
          await banco.from("push_inscricoes").delete().eq("endpoint", a.endpoint);
          situacao = "aparelho saiu";
          break;
        }
        if (st && st !== 429 && st < 500) break; // recusado de vez: repetir não adianta
        if (n < TENTATIVAS) await new Promise((r) => setTimeout(r, n * 1500));
      }
    }
    if (situacao !== "aceito") console.error("push:", aviso.chave, situacao);
    await anotar(new URL(a.endpoint).hostname, situacao);
  }
  return entregues;
}
