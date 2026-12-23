// Sessão: função "trakt" (Supabase Edge Function). O Stremio avisa o Trakt do que foi visto; esta função lê o Trakt.
// Ações (campo "acao"): estado, ligar (pede o código), confirmar (vê se o código foi aceito), desligar: de quem está logado.
//   rotina -> a cada 10 minutos (pg_cron, com o segredo): o que terminou entra no Diário; o que parou vira pergunta.
import { createClient } from "jsr:@supabase/supabase-js@2";
import * as webpush from "jsr:@negrel/webpush@0.5.0";

const URL_PROJETO = Deno.env.get("SUPABASE_URL")!;
const banco = createClient(URL_PROJETO, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const CLIENTE = (Deno.env.get("TRAKT_CLIENT_ID") || "").trim();
const SEGREDO = (Deno.env.get("TRAKT_CLIENT_SECRET") || "").trim();
const MIN = 60e3, HORA = 60 * MIN, DIA = 24 * HORA;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (corpo: unknown, status = 200) =>
  new Response(JSON.stringify(corpo), { status, headers: { ...cors, "Content-Type": "application/json" } });
const iso = (ms: number) => new Date(ms).toISOString();
const diaBrasilia = (quando: string | number) => new Date(quando).toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
// deno-lint-ignore no-explicit-any
type Obj = Record<string, any>;

/** Resultado de um pedido ao banco; erro vira exceção, para nada passar batido. */
async function ok(pedido: PromiseLike<Obj>): Promise<any> {
  const { data, error } = await pedido;
  if (error) throw new Error(`banco: ${error.message}`);
  return data;
}

/* ---------- Trakt ---------- */
const cabecalho = { "Content-Type": "application/json", "User-Agent": "Sessao/1.0", "trakt-api-key": CLIENTE, "trakt-api-version": "2" };
const auth = (caminho: string, corpo: Obj) => fetch(`https://auth.trakt.tv/oauth/${caminho}`, {
  method: "POST", headers: cabecalho,
  body: JSON.stringify({ client_id: CLIENTE, ...(SEGREDO && caminho !== "device/code" ? { client_secret: SEGREDO } : {}), ...corpo }),
});
async function ler(caminho: string, token: string) {
  const r = await fetch(`https://api.trakt.tv/${caminho}`, { headers: { ...cabecalho, Authorization: `Bearer ${token}` } });
  if (r.status === 204) return null;
  if (!r.ok) throw new Error(`trakt ${caminho.split("?")[0]}: ${r.status}`);
  return r.json();
}
const tokens = (t: Obj) => ({ access_token: t.access_token, refresh_token: t.refresh_token, expira_em: iso(Date.now() + t.expires_in * 1000), erro: null });

/** Token válido. O de renovar só serve uma vez: o novo é gravado na hora (quem chama já reservou a conta). */
async function acesso(c: Obj): Promise<string | null> {
  if (Date.parse(c.expira_em) - Date.now() > DIA) return c.access_token;
  const r = await auth("token", { refresh_token: c.refresh_token, grant_type: "refresh_token", redirect_uri: "urn:ietf:wg:oauth:2.0:oob" });
  if (r.ok) {
    const novo = tokens(await r.json());
    await ok(banco.from("trakt_contas").update(novo).eq("user_id", c.user_id));
    return novo.access_token;
  }
  if (r.status === 400 || r.status === 401) {
    await ok(banco.from("trakt_contas").update({ access_token: null, refresh_token: null, erro: "reconectar" }).eq("user_id", c.user_id));
    return null;
  }
  throw new Error(`trakt token: ${r.status}`);
}

/* ---------- resumo do título, no mesmo formato que o app grava ---------- */
const GENEROS: Record<number, string> = {
  28: "Ação", 12: "Aventura", 16: "Animação", 35: "Comédia", 80: "Crime", 99: "Documentário", 18: "Drama", 10751: "Família",
  14: "Fantasia", 36: "História", 27: "Terror", 10402: "Música", 9648: "Mistério", 10749: "Romance", 878: "Ficção científica",
  10770: "Filme para TV", 53: "Suspense", 10752: "Guerra", 37: "Faroeste", 10759: "Ação e aventura", 10762: "Infantil",
  10763: "Notícias", 10764: "Reality", 10765: "Ficção científica e fantasia", 10766: "Novela", 10767: "Talk show", 10768: "Guerra e política",
};
async function garantirResumo(tipo: string, id: number) {
  if ((await ok(banco.from("cache_titulos").select("tmdb_id").eq("tipo", tipo).eq("tmdb_id", id))).length) return;
  const chave = (await ok(banco.from("segredos").select("valor").eq("nome", "tmdb")))[0]?.valor;
  const serie = tipo === "serie";
  const r = await fetch(`https://api.themoviedb.org/3/${serie ? "tv" : "movie"}/${id}?language=en-US&append_to_response=${serie ? "aggregate_credits" : "credits"}&api_key=${chave}`);
  if (!r.ok) throw new Error(`tmdb ${tipo} ${id}: ${r.status}`);
  const d: Obj = await r.json();
  const pessoas = (l: Obj[], n: number) => (l || []).slice(0, n).map((p) => ({ id: p.id, nome: p.name }));
  const data = (serie ? d.first_air_date : d.release_date) || "";
  const resumo = {
    titulo: serie ? d.name : d.title, ano: data ? Number(data.slice(0, 4)) : null, data, poster: d.poster_path || "",
    duracao: (serie ? d.episode_run_time?.[0] : d.runtime) || 0, generos: (d.genres || []).map((g: Obj) => GENEROS[g.id] || g.name),
    diretores: serie ? pessoas(d.created_by, 3) : pessoas((d.credits?.crew || []).filter((c: Obj) => c.job === "Director"), 3),
    elenco: pessoas((serie ? d.aggregate_credits : d.credits)?.cast, 8),
    nota: d.vote_average || 0, votos: d.vote_count || 0, pop: d.popularity || 0, ...(serie ? {} : { imdb: d.imdb_id || "" }),
  };
  await ok(banco.from("cache_titulos").upsert({ tipo, tmdb_id: id, resumo }, { onConflict: "tipo,tmdb_id", ignoreDuplicates: true }));
}

/* ---------- o que terminou ---------- */
async function lembrar(user: string, id: number, motivo: string, vistoEm: string, perguntarEm: string) {
  const chave = { user_id: user, tmdb_id: id };
  const atual = (await ok(banco.from("lembretes_nota").select("*").match(chave)))[0];
  if (atual?.resolvido_em && Date.parse(atual.resolvido_em) > Date.parse(vistoEm)) return; // já respondeu depois disso
  if (atual && !atual.resolvido_em && motivo === "parou") {
    if (atual.motivo === "terminou" || Date.parse(atual.visto_em) > Date.parse(vistoEm)) return;
    if (atual.avisado_em && Date.parse(atual.visto_em) === Date.parse(vistoEm)) return; // já perguntou desta vez
  }
  await ok(banco.from("lembretes_nota").upsert({ ...chave, motivo, visto_em: vistoEm, perguntar_em: perguntarEm, avisado_em: null, resolvido_em: null }));
}
const responder = (user: string, id: number) =>
  ok(banco.from("lembretes_nota").update({ resolvido_em: iso(Date.now()) }).match({ user_id: user, tmdb_id: id }).is("resolvido_em", null));

async function filmeTerminou(user: string, id: number, quando: string) {
  await garantirResumo("filme", id);
  const chave = { user_id: user, tipo: "filme", tmdb_id: id };
  const antes = (await ok(banco.from("avaliacoes").select("visto, nota").match(chave)))[0];
  const dia = diaBrasilia(quando);
  const ms = Date.parse(quando);
  // já há sessão nesses dias (marcou à mão, ou o Stremio avisou duas vezes): não repete a linha
  const perto = await ok(banco.from("diario").select("id").match(chave).gte("data", diaBrasilia(ms - 2 * DIA)).lte("data", diaBrasilia(ms + 2 * DIA)));
  if (!perto.length) {
    await ok(banco.from("diario").insert({ ...chave, data: dia, nota: antes?.nota ?? null, revisto: !!antes?.visto, origem: "trakt" }));
  }
  if (!antes) await ok(banco.from("avaliacoes").insert({ ...chave, visto: true, atualizado_em: iso(Date.now()) }));
  else if (!antes.visto) await ok(banco.from("avaliacoes").update({ visto: true, atualizado_em: iso(Date.now()) }).match(chave));
  await ok(banco.from("quero_ver").delete().match({ ...chave, juntos: false }));
  if (antes?.nota == null) await lembrar(user, id, "terminou", quando, iso(Date.now()));
  else await responder(user, id);
}

async function episodioTerminou(user: string, serie: number, t: number, e: number, quando: string) {
  await garantirResumo("serie", serie);
  const chave = { user_id: user, tipo: "serie", tmdb_id: serie };
  await ok(banco.from("episodios_vistos").upsert({ user_id: user, serie_id: serie, temporada: t, episodio: e, data: diaBrasilia(quando) },
    { onConflict: "user_id,serie_id,temporada,episodio", ignoreDuplicates: true }));
  const agora = { seguindo: true, atualizado_em: iso(Date.now()) };
  const mudou = await ok(banco.from("avaliacoes").update(agora).match(chave).select("tmdb_id"));
  if (!mudou.length) await ok(banco.from("avaliacoes").insert({ ...chave, visto: false, ...agora }));
  await ok(banco.from("quero_ver").delete().match({ ...chave, juntos: false }));
}

async function historico(c: Obj, token: string) {
  const inicio = iso(Math.max(Date.parse(c.desde), Date.now() - 7 * DIA)); // só o que foi visto depois de conectar
  const itens: Obj[] = [];
  for (let p = 1; p <= 20; p++) {
    const parte = await ler(`sync/history?start_at=${encodeURIComponent(inicio)}&page=${p}&limit=100`, token);
    if (!parte?.length) break;
    itens.push(...parte);
  }
  const validos = itens.filter((h) => Date.parse(h.watched_at) >= Date.parse(inicio));
  if (!validos.length) return 0;
  const lidos = new Set((await ok(banco.from("trakt_lidos").select("historico_id").eq("user_id", c.user_id).gte("lido_em", iso(Date.now() - 9 * DIA)).order("lido_em", { ascending: false }).limit(1000))).map((x: Obj) => x.historico_id));
  let novos = 0;
  for (const h of validos.reverse()) { // do mais antigo para o mais novo
    if (lidos.has(h.id)) continue;
    try {
      if (h.type === "movie" && h.movie?.ids?.tmdb) await filmeTerminou(c.user_id, h.movie.ids.tmdb, h.watched_at);
      else if (h.type === "episode" && h.show?.ids?.tmdb && h.episode) await episodioTerminou(c.user_id, h.show.ids.tmdb, h.episode.season, h.episode.number, h.watched_at);
      await ok(banco.from("trakt_lidos").upsert({ user_id: c.user_id, historico_id: h.id }));
      novos++;
    } catch (erro) { console.error("item do histórico:", String(erro)); } // tenta de novo na próxima rodada
  }
  return novos;
}

/* ---------- o que ficou no meio ---------- */
async function pelaMetade(c: Obj, token: string) {
  const user = c.user_id;
  const semNota = async (id: number) => (await ok(banco.from("avaliacoes").select("nota").match({ user_id: user, tipo: "filme", tmdb_id: id })))[0]?.nota == null;
  const inicio = Math.max(Date.parse(c.desde), Date.now() - 2 * DIA);
  for (const p of await ler(`sync/playback?start_at=${encodeURIComponent(iso(inicio))}&page=1&limit=50`, token) || []) {
    const id = p.movie?.ids?.tmdb;
    if (p.type !== "movie" || !id || Date.parse(p.paused_at) < inicio) continue;
    if (p.progress >= 50) {
      if (!(await semNota(id))) continue;
      await garantirResumo("filme", id);
      await lembrar(user, id, "parou", p.paused_at, iso(Date.parse(p.paused_at) + 3 * HORA));
    } else { // largou antes da metade: não pergunta
      await ok(banco.from("lembretes_nota").delete().match({ user_id: user, tmdb_id: id, motivo: "parou" }).is("resolvido_em", null).is("avisado_em", null).lt("visto_em", p.paused_at));
    }
  }
  // tocando agora: se o Stremio fechar sem avisar o fim, a pergunta sai uma hora depois do fim previsto
  const w = await ler("users/me/watching", token);
  const id = w?.type === "movie" && w.movie?.ids?.tmdb;
  if (id && await semNota(id)) {
    await garantirResumo("filme", id);
    await lembrar(user, id, "parou", w.started_at, iso(Date.parse(w.expires_at) + HORA));
  }
}

/* ---------- avisos no celular ---------- */
async function avisar() {
  const hora = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "America/Sao_Paulo", hour: "2-digit", hourCycle: "h23" }).format(new Date()));
  if (hora < 9) return 0; // de madrugada não toca; sai às 9h
  const fila = await ok(banco.from("lembretes_nota").select("*").is("resolvido_em", null).is("avisado_em", null).lte("perguntar_em", iso(Date.now())));
  if (!fila.length) return 0;
  const vapid = (await ok(banco.from("config_servidor").select("valor").eq("nome", "vapid")))[0]?.valor;
  if (!vapid) return 0;
  const servidor = await webpush.ApplicationServer.new({ contactInformation: URL_PROJETO, vapidKeys: await webpush.importVapidKeys(vapid, { extractable: false }) });
  let entregues = 0;
  for (const l of fila) {
    const nota = (await ok(banco.from("avaliacoes").select("nota").match({ user_id: l.user_id, tipo: "filme", tmdb_id: l.tmdb_id })))[0]?.nota;
    if (nota != null) { await responder(l.user_id, l.tmdb_id); continue; }
    await ok(banco.from("lembretes_nota").update({ avisado_em: iso(Date.now()) }).match({ user_id: l.user_id, tmdb_id: l.tmdb_id })); // antes do envio: sai uma vez só
    const nome = (await ok(banco.from("cache_titulos").select("resumo").eq("tipo", "filme").eq("tmdb_id", l.tmdb_id)))[0]?.resumo?.titulo || "o filme";
    const aviso = l.motivo === "terminou"
      ? { chave: `nota:${l.tmdb_id}`, titulo: nome, corpo: "Já está no seu Diário. Que nota?", url: `#/filme/${l.tmdb_id}` }
      : { chave: `nota:${l.tmdb_id}`, titulo: nome, corpo: "Terminou? Que nota?", url: "#/inicio" };
    for (const a of await ok(banco.from("push_inscricoes").select("endpoint, chaves").eq("user_id", l.user_id))) {
      try {
        await servidor.subscribe({ endpoint: a.endpoint, keys: a.chaves }).pushTextMessage(JSON.stringify(aviso), { ttl: 86400 });
        entregues++;
      } catch (erro) {
        if (erro instanceof webpush.PushMessageError && (erro.isGone() || [404, 410].includes(erro.response.status))) await banco.from("push_inscricoes").delete().eq("endpoint", a.endpoint);
        else console.error("push falhou:", String(erro));
      }
    }
  }
  return entregues;
}

async function rotina() {
  const agora = iso(Date.now());
  // reserva as contas livres: duas rodadas ao mesmo tempo não leem a mesma conta
  const contas = await ok(banco.from("trakt_contas").update({ ocupado_ate: iso(Date.now() + 5 * MIN) })
    .not("access_token", "is", null).or(`ocupado_ate.is.null,ocupado_ate.lt.${agora}`).select("*"));
  let novos = 0;
  let falhas = 0;
  for (const c of contas) {
    try {
      const token = await acesso(c);
      if (token) {
        novos += await historico(c, token);
        await pelaMetade(c, token);
        await ok(banco.from("trakt_contas").update({ ultima_leitura: agora }).eq("user_id", c.user_id));
      }
    } catch (erro) { falhas++; console.error("conta:", String(erro)); }
    await banco.from("trakt_contas").update({ ocupado_ate: null }).eq("user_id", c.user_id);
  }
  await ok(banco.from("trakt_lidos").delete().lt("lido_em", iso(Date.now() - 30 * DIA)));
  return { contas: contas.length, novos, falhas, entregues: await avisar() };
}

/* ---------- pedidos do app ---------- */
async function pedido(acao: string, user: string) {
  const minha = () => banco.from("trakt_contas").select("*").eq("user_id", user);
  if (acao === "estado") {
    const c = (await ok(minha()))[0];
    return json({ pronto: !!CLIENTE, ligado: !!c?.access_token, reconectar: c?.erro === "reconectar", codigo: c?.codigo?.ate > Date.now(), ultima: c?.ultima_leitura || null });
  }
  if (!CLIENTE) return json({ erro: "falta configurar" }, 503);
  if (acao === "ligar") {
    const r = await auth("device/code", {});
    if (!r.ok) { console.error("device/code:", r.status, await r.text()); return json({ erro: "trakt" }, 502); }
    const d = await r.json();
    await ok(banco.from("trakt_contas").upsert({ user_id: user, codigo: { valor: d.device_code, ate: Date.now() + d.expires_in * 1000 } }));
    return json({ codigo: d.user_code, endereco: d.verification_url, intervalo: d.interval, dura: d.expires_in });
  }
  if (acao === "confirmar") {
    const c = (await ok(minha()))[0];
    if (!c?.codigo) return json({ situacao: c?.access_token ? "ligado" : "venceu" });
    if (c.codigo.ate < Date.now()) return json({ situacao: "venceu" });
    const r = await auth("device/token", { code: c.codigo.valor });
    if (r.ok) {
      await ok(banco.from("trakt_contas").update({ ...tokens(await r.json()), codigo: null, desde: c.desde || iso(Date.now()), ocupado_ate: null }).eq("user_id", user));
      return json({ situacao: "ligado" });
    }
    await r.body?.cancel();
    if (r.status === 400 || r.status === 429) return json({ situacao: "esperando" });
    if (r.status >= 500) return json({ situacao: "esperando" });
    console.error("device/token:", r.status);
    return json({ situacao: r.status === 418 ? "negado" : r.status === 401 || r.status === 403 ? "recusado" : "venceu" });
  }
  if (acao === "desligar") {
    const c = (await ok(minha()))[0];
    if (c?.access_token) await auth("revoke", { token: c.access_token }).then((r) => r.body?.cancel()).catch(() => {});
    await ok(banco.from("trakt_contas").delete().eq("user_id", user));
    await ok(banco.from("lembretes_nota").delete().eq("user_id", user));
    return json({ ligado: false });
  }
  return json({ erro: "ação desconhecida" }, 400);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const { acao = "" } = await req.json().catch(() => ({}));
    if (acao === "rotina") {
      const segredo = (await ok(banco.from("config_servidor").select("valor").eq("nome", "segredo_cron")))[0]?.valor;
      if (!segredo || req.headers.get("x-sessao-segredo") !== segredo) return json({ erro: "não autorizado" }, 401);
      return json(await rotina());
    }
    const { data: { user } } = await banco.auth.getUser((req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, ""));
    if (!user || !(await ok(banco.from("perfis").select("id").eq("id", user.id).eq("ativo", true))).length) return json({ erro: "entre na sua conta" }, 401);
    return await pedido(acao, user.id);
  } catch (erro) {
    console.error(String(erro));
    return json({ erro: "não deu agora" }, 500);
  }
});
