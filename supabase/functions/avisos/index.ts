// Sessão: função "avisos" (Supabase Edge Function, sem custo no plano grátis).
// Ações (campo "acao" do corpo):
//   vapid   -> devolve a chave pública do push (qualquer um pode pedir; não é segredo)
//   teste   -> manda um aviso de teste para os aparelhos de quem está logado
//   semanal -> rotina semanal: grava no banco as datas já anunciadas dos próximos episódios
//   diario  -> avisos do dia: episódio novo e estreia marcada com "Avisar"
//   achou   -> quem está logado achou o símbolo escondido da rodada: avisa o outro, se ele ainda não achou
//   comentou-> quem está logado acabou de comentar uma review: avisa o outro (corpo: tipo e tmdb_id do título)
//   ideias  -> a cada 30 minutos: novidades com limite por dia (regras em ideias.ts)
//   nahora  -> a cada 5 minutos: o que o outro acabou de fazer (regras em nahora.ts)
// "semanal", "diario", "ideias" e "nahora" só rodam com o segredo dos agendamentos (pg_cron), guardado no banco.
// As chaves do push são geradas aqui na primeira vez e ficam na tabela config_servidor.
import { createClient } from "jsr:@supabase/supabase-js@2";
import * as webpush from "jsr:@negrel/webpush@0.5.0";
import { type Aviso, enviarPara } from "../_comum/push.ts";
import { deMadrugada, ideias } from "./ideias.ts";
import { naHora, textoDoComentario } from "./nahora.ts";

const URL_PROJETO = Deno.env.get("SUPABASE_URL")!;
const banco = createClient(URL_PROJETO, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

/** Comentário e símbolo feitos de madrugada esperam na fila (prioridade 0, fora do limite) e saem às 9h. */
async function enviar(servidor: webpush.ApplicationServer, userId: string, aviso: Aviso) {
  if (!deMadrugada() || !["comentario", "simbolo"].includes(aviso.tipo || "")) return enviarPara(banco, servidor, userId, aviso);
  const { error } = await banco.from("avisos_fila").upsert({
    user_id: userId, tipo: aviso.tipo, chave: `${aviso.chave}:${userId}`, titulo: aviso.titulo, corpo: aviso.corpo, url: aviso.url,
    prioridade: 0, vale_ate: new Date(Date.now() + 12 * 36e5).toISOString(),
  }, { onConflict: "chave", ignoreDuplicates: true });
  if (error) throw new Error(`fila: ${error.message}`);
  return 0;
}

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-sessao-segredo",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (corpo: unknown, status = 200) =>
  new Response(JSON.stringify(corpo), { status, headers: { ...cors, "Content-Type": "application/json" } });

async function config(nome: string) {
  const { data, error } = await banco.from("config_servidor").select("valor").eq("nome", nome).maybeSingle();
  // erro de leitura não é "não existe": sem isto, uma falha passageira do banco geraria chaves novas por cima das antigas
  if (error) throw new Error(`config ${nome}: ${error.message}`);
  return data?.valor ?? null;
}

async function chavesVapid(): Promise<CryptoKeyPair> {
  let salvas = await config("vapid");
  if (!salvas) {
    const novas = await webpush.generateVapidKeys({ extractable: true });
    salvas = await webpush.exportVapidKeys(novas);
    await banco.from("config_servidor").upsert({ nome: "vapid", valor: salvas });
  }
  return webpush.importVapidKeys(salvas, { extractable: false });
}

/** Data de hoje em Brasília, AAAA-MM-DD. */
const hojeBrasilia = () => new Date().toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
/** Rodada dos jogos, igual à do app: troca à meia-noite e ao meio-dia de Brasília ("2026-11-20" de manhã, "2026-11-20b" depois). */
const rodadaBrasilia = () => {
  const hora = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "America/Sao_Paulo", hour: "2-digit", hourCycle: "h23" }).format(new Date()));
  return hojeBrasilia() + (hora >= 12 ? "b" : "");
};
const dois = (n: number) => String(n).padStart(2, "0");

async function tmdb(caminho: string, chave: string) {
  const r = await fetch(`https://api.themoviedb.org/3/${caminho}?language=en-US&api_key=${chave}`);
  return r.ok ? r.json() : null;
}

/** Rotina semanal: salva o calendário já anunciado da temporada atual de cada série acompanhada. */
async function semanal() {
  const { data: seg } = await banco.from("segredos").select("valor").eq("nome", "tmdb").maybeSingle();
  if (!seg?.valor) return { erro: "a chave do TMDB não está no banco" };
  const { data: segue } = await banco.from("series_acompanhadas").select("serie_id");
  const ids = [...new Set((segue || []).map((x) => x.serie_id))];
  const hoje = hojeBrasilia();
  let episodios = 0;
  for (const id of ids) {
    const s = await tmdb(`tv/${id}`, seg.valor);
    const t = s?.next_episode_to_air?.season_number;
    if (!t) continue;
    const temp = await tmdb(`tv/${id}/season/${t}`, seg.valor);
    const linhas = (temp?.episodes || [])
      .filter((e: { air_date?: string }) => e.air_date && e.air_date >= hoje)
      .map((e: { episode_number: number; name?: string; air_date: string }) => ({
        serie_id: id, temporada: t, episodio: e.episode_number, serie: s.name, nome: e.name || "", data: e.air_date,
        atualizado_em: new Date().toISOString(),
      }));
    if (linhas.length) {
      await banco.from("agenda_episodios").upsert(linhas);
      episodios += linhas.length;
    }
  }
  // limpeza: episódios que já passaram há mais de um mês e avisos antigos
  const mesPassado = new Date(Date.now() - 30 * 864e5).toISOString();
  await banco.from("agenda_episodios").delete().lt("data", mesPassado.slice(0, 10));
  await banco.from("avisos_enviados").delete().lt("enviado_em", mesPassado);
  await banco.from("avisos_entregas").delete().lt("quando", mesPassado);
  const resumo = { quando: new Date().toISOString(), series: ids.length, episodios };
  await banco.from("config_servidor").upsert({ nome: "ultima_rotina", valor: resumo });
  return resumo;
}

/** Avisos do dia. Lê só o banco (não consulta nenhum site de fora). */
async function diario() {
  const hoje = hojeBrasilia();
  const fila: { userId: string; aviso: Aviso }[] = [];

  const [{ data: eps }, { data: segue }, { data: estreias }] = await Promise.all([
    banco.from("agenda_episodios").select("*").eq("data", hoje),
    banco.from("series_acompanhadas").select("user_id, serie_id"),
    banco.from("avisos_estreia").select("*").eq("data", hoje),
  ]);

  for (const e of eps || []) {
    for (const s of (segue || []).filter((x) => x.serie_id === e.serie_id)) {
      fila.push({ userId: s.user_id, aviso: {
        tipo: "episodio", chave: `ep:${e.serie_id}:${e.temporada}:${e.episodio}:${s.user_id}`,
        titulo: `Episódio novo: ${e.serie}`,
        corpo: `S${dois(e.temporada)} E${dois(e.episodio)}${e.nome ? ` · ${e.nome}` : ""} sai hoje.`,
        url: `#/serie/${e.serie_id}`,
      } });
    }
  }
  for (const x of estreias || []) {
    fila.push({ userId: x.user_id, aviso: {
      tipo: "estreia", chave: `estreia:${x.tmdb_id}:${x.user_id}`, titulo: `Estreia hoje: ${x.titulo}`,
      corpo: "Chegou aos cinemas do Brasil.", url: `#/filme/${x.tmdb_id}`,
    } });
  }
  if (!fila.length) return { dia: hoje, avisos: 0, entregues: 0 };
  const servidor = await webpush.ApplicationServer.new({ contactInformation: URL_PROJETO, vapidKeys: await chavesVapid() });
  let avisos = 0;
  let entregues = 0;
  for (const { userId, aviso } of fila) {
    // cada aviso sai uma vez só: a chave entra em avisos_enviados antes do envio
    const { error } = await banco.from("avisos_enviados").insert({ chave: aviso.chave });
    if (error) continue;
    avisos++;
    entregues += await enviar(servidor, userId, aviso);
  }
  return { dia: hoje, avisos, entregues };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const corpo = await req.json().catch(() => ({}));
    const acao = corpo?.acao || "";

    if (acao === "vapid") {
      return json({ chave: await webpush.exportApplicationServerKey(await chavesVapid()) });
    }

    if (acao === "teste") {
      const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      const { data: { user } } = await banco.auth.getUser(token);
      if (!user) return json({ erro: "entre na sua conta" }, 401);
      const servidor = await webpush.ApplicationServer.new({ contactInformation: URL_PROJETO, vapidKeys: await chavesVapid() });
      const entregues = await enviar(servidor, user.id, {
        chave: `teste:${Date.now()}`, titulo: "Sessão", corpo: "Os avisos estão funcionando neste aparelho.", url: "#/inicio",
      });
      return json({ entregues });
    }

    if (acao === "achou") {
      const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      const { data: { user } } = await banco.auth.getUser(token);
      if (!user) return json({ erro: "entre na sua conta" }, 401);
      const hoje = rodadaBrasilia();
      // só vale se a pessoa achou mesmo nesta rodada, e o aviso sai uma vez só por rodada
      const { data: achados } = await banco.from("ovo_achados").select("user_id").eq("dia", hoje);
      if (!(achados || []).some((a) => a.user_id === user.id)) return json({ erro: "nada achado nesta rodada" }, 400);
      const { error } = await banco.from("avisos_enviados").insert({ chave: `ovo:${hoje}:${user.id}` });
      if (error) return json({ entregues: 0 });
      const { data: perfis } = await banco.from("perfis").select("id, nome").eq("ativo", true);
      const nome = (perfis || []).find((p) => p.id === user.id)?.nome || "O outro";
      const servidor = await webpush.ApplicationServer.new({ contactInformation: URL_PROJETO, vapidKeys: await chavesVapid() });
      let entregues = 0;
      for (const p of (perfis || []).filter((x) => x.id !== user.id && !(achados || []).some((a) => a.user_id === x.id))) {
        entregues += await enviar(servidor, p.id, {
          tipo: "simbolo", chave: `ovo:${hoje}:${user.id}`, titulo: "Sessão", corpo: `${nome} achou o símbolo escondido da vez. Falta você.`, url: "#/perfil",
        });
      }
      return json({ entregues });
    }

    if (acao === "comentou") {
      const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      const { data: { user } } = await banco.auth.getUser(token);
      if (!user) return json({ erro: "entre na sua conta" }, 401);
      const tipo = corpo?.tipo === "serie" ? "serie" : "filme";
      const tmdbId = Number(corpo?.tmdb_id) || 0;
      // só vale se a pessoa comentou mesmo este título agora há pouco, e cada comentário avisa uma vez só
      const desde = new Date(Date.now() - 3 * 60e3).toISOString();
      const { data: recentes } = await banco.from("comentarios_review").select("id, user_id, autor_id, texto")
        .eq("user_id", user.id).eq("tipo", tipo).eq("tmdb_id", tmdbId).gte("criado_em", desde).order("criado_em", { ascending: false }).limit(1);
      const comentario = recentes?.[0];
      if (!comentario) return json({ erro: "nenhum comentário recente" }, 400);
      const { error } = await banco.from("avisos_enviados").insert({ chave: `com:${comentario.id}` });
      if (error) return json({ entregues: 0 });
      const [{ data: perfis }, { data: titulo }] = await Promise.all([
        banco.from("perfis").select("id, nome").eq("ativo", true),
        banco.from("cache_titulos").select("resumo").eq("tipo", tipo).eq("tmdb_id", tmdbId).maybeSingle(),
      ]);
      const nome = (perfis || []).find((p) => p.id === user.id)?.nome || "O outro";
      const nomeDoTitulo = (titulo?.resumo as { titulo?: string } | null)?.titulo || "um título";
      const servidor = await webpush.ApplicationServer.new({ contactInformation: URL_PROJETO, vapidKeys: await chavesVapid() });
      let entregues = 0;
      for (const p of (perfis || []).filter((x) => x.id !== user.id)) {
        entregues += await enviar(servidor, p.id, {
          tipo: "comentario", chave: `com:${comentario.id}`, titulo: "Sessão",
          corpo: textoDoComentario(comentario, nome, p.id, nomeDoTitulo), url: `#/${tipo}/${tmdbId}`,
        });
      }
      return json({ entregues });
    }

    if (acao === "semanal" || acao === "diario" || acao === "ideias" || acao === "nahora") {
      const segredo = await config("segredo_cron");
      if (!segredo || req.headers.get("x-sessao-segredo") !== segredo) return json({ erro: "não autorizado" }, 401);
      if (acao === "ideias" || acao === "nahora") {
        let servidor: webpush.ApplicationServer | null = null;
        return json(await (acao === "ideias" ? ideias : naHora)(banco, async (userId, aviso) => {
          servidor ??= await webpush.ApplicationServer.new({ contactInformation: URL_PROJETO, vapidKeys: await chavesVapid() });
          return enviar(servidor, userId, aviso);
        }));
      }
      return json(acao === "semanal" ? await semanal() : await diario());
    }

    return json({ erro: "ação desconhecida" }, 400);
  } catch (erro) {
    console.error(erro);
    return json({ erro: String(erro) }, 500);
  }
});
