// O que o outro acabou de fazer: comentário, review, filme visto, notas muito diferentes e título novo na lista dos dois.
// Roda a cada 5 minutos e avisa logo, fora do limite diário (que vale para as sugestões de ideias.ts).
// O comentário também sai na hora, pedido pelo app de quem comentou; aqui é a garantia, se aquele pedido se perder.
// Lê só o que é recente: a rotina roda muitas vezes por dia.
// deno-lint-ignore-file no-explicit-any
import type { Aviso } from "../_comum/push.ts";
import { deMadrugada, HORA, iso, juntar, num } from "./ideias.ts";

type Obj = Record<string, any>;
type Enviar = (userId: string, aviso: Aviso) => Promise<number>;

const MIN = 6e4;
const COM_NOTA = 5 * MIN; // a pessoa pode estar ajustando a nota
const SEM_NOTA = 15 * MIN; // tempo para ela dar a nota, se for dar
const ATRAS = 24 * HORA; // o que passou da madrugada, ou de uma falha, ainda sai
const FOLGA = 30 * MIN; // entre dois avisos de "viu": quem marca vários filmes seguidos vira um aviso só

const trecho = (texto: any) => {
  const t = String(texto || "").replace(/\s+/g, " ").trim();
  return t.length > 90 ? `${t.slice(0, 89).trimEnd()}…` : t;
};

/** Texto do aviso de um comentário para `para`. */
export function textoDoComentario(c: Obj, nome: string, para: string, titulo: string) {
  const onde = c.autor_id === para ? `comentou a sua review de ${titulo}` : c.autor_id === c.user_id ? `respondeu na review de ${titulo}` : `comentou na review de ${titulo}`;
  const t = trecho(c.texto);
  return `${nome} ${onde}${t ? `: "${t}"` : "."}`;
}

export async function naHora(banco: any, enviar: Enviar) {
  const agora = Date.now();
  if (deMadrugada(agora)) return { fora: true };
  const ok = async (pedido: PromiseLike<Obj>): Promise<any> => {
    const { data, error } = await pedido;
    if (error) throw new Error(`banco: ${error.message}`);
    return data;
  };
  const [perfis, config] = await Promise.all([
    ok(banco.from("perfis").select("id, nome").eq("ativo", true)),
    ok(banco.from("config_servidor").select("valor").eq("nome", "avisos_desde")),
  ]);
  const inicio = iso(Math.max(Date.parse(config[0]?.valor || iso(agora)), agora - ATRAS));
  const outroDe = (id: string) => perfis.find((p: Obj) => p.id !== id);
  const nomeDe = (id: string) => perfis.find((p: Obj) => p.id === id)?.nome || "O outro";
  const erros: string[] = [];
  let enviados = 0;
  const regra = async (nome: string, fn: () => Promise<void>) => { try { await fn(); } catch (e) { erros.push(nome); console.error(`na hora, ${nome}:`, String(e)); } };
  const tituloDe = async (tipo: string, id: number) => (await ok(banco.from("cache_titulos").select("resumo").eq("tipo", tipo).eq("tmdb_id", id)))[0]?.resumo?.titulo || "um título";
  /** Quais destas chaves já saíram (por aqui ou, nos primeiros dias, pela fila antiga)? */
  const jaSairam = async (chaves: string[]) => {
    if (!chaves.length) return new Set<string>();
    const [a, b] = await Promise.all([
      ok(banco.from("avisos_enviados").select("chave").in("chave", chaves)), ok(banco.from("avisos_fila").select("chave").in("chave", chaves).not("enviado_em", "is", null)),
    ]);
    return new Set<string>([...a, ...b].map((x: Obj) => x.chave));
  };
  /** Reserva a chave antes de mandar: duas rodadas ao mesmo tempo não mandam o mesmo aviso. */
  const reservar = async (chave: string) => !(await banco.from("avisos_enviados").insert({ chave })).error;

  await regra("comentario", async () => {
    const linhas = await ok(banco.from("comentarios_review").select("id, user_id, autor_id, tipo, tmdb_id, texto").gte("criado_em", inicio).lte("criado_em", iso(agora - MIN)).order("id"));
    const ja = await jaSairam(linhas.map((c: Obj) => `com:${c.id}`));
    for (const c of linhas) {
      const p = outroDe(c.user_id);
      if (!p || ja.has(`com:${c.id}`) || !(await reservar(`com:${c.id}`))) continue;
      enviados += await enviar(p.id, { tipo: "comentario", chave: `com:${c.id}`, titulo: "Sessão", corpo: textoDoComentario(c, nomeDe(c.user_id), p.id, await tituloDe(c.tipo, c.tmdb_id)), url: `#/${c.tipo}/${c.tmdb_id}` });
    }
  });

  // review nova: leva a nota e o começo do texto, e toma o lugar do "viu" desse filme
  const comReview = new Set<string>();
  await regra("review", async () => {
    const linhas = await ok(banco.from("avaliacoes").select("user_id, tipo, tmdb_id, nota, review, spoiler, atualizado_em").not("review", "is", null).gte("review_em", inicio).order("review_em"));
    const escritas = linhas.filter((a: Obj) => trecho(a.review) && outroDe(a.user_id));
    for (const a of escritas) comReview.add(`${a.user_id}:${a.tipo}:${a.tmdb_id}`);
    const chaveDe = (a: Obj) => `review:${a.user_id}:${a.tipo}:${a.tmdb_id}`;
    const ja = await jaSairam(escritas.map(chaveDe));
    const novas = escritas.filter((a: Obj) => !ja.has(chaveDe(a)) && Date.parse(a.atualizado_em) <= agora - COM_NOTA);
    for (const a of novas) {
      if (!(await reservar(chaveDe(a))) || novas.length > 5) continue; // muitas de uma vez é importação: não vira enxurrada
      const p = outroDe(a.user_id);
      const minha = (await ok(banco.from("avaliacoes").select("nota").eq("user_id", p.id).eq("tipo", a.tipo).eq("tmdb_id", a.tmdb_id)))[0]?.nota;
      const nome = nomeDe(a.user_id);
      const fez = a.nota != null ? `${nome} deu ${num(a.nota)}${minha != null ? `, você deu ${num(minha)}` : ""}` : `${nome} escreveu uma review`;
      enviados += await enviar(p.id, { tipo: "comentario", chave: chaveDe(a), titulo: await tituloDe(a.tipo, a.tmdb_id), corpo: a.spoiler ? `${fez}. A review tem spoiler.` : `${fez}: "${trecho(a.review)}"`, url: `#/${a.tipo}/${a.tmdb_id}` });
    }
  });

  await regra("viu", async () => {
    const [diario, mexidas] = await Promise.all([
      ok(banco.from("diario").select("id, user_id, tmdb_id, nota, revisto, criado_em").eq("tipo", "filme").neq("origem", "letterboxd").gte("criado_em", inicio).order("id")),
      ok(banco.from("avaliacoes").select("tmdb_id, atualizado_em").eq("tipo", "filme").gte("atualizado_em", inicio).order("atualizado_em", { ascending: false }).limit(200)),
    ]);
    const ids = [...new Set<number>([...diario, ...mexidas].map((x: Obj) => x.tmdb_id))];
    if (!ids.length) return;
    const notas = await ok(banco.from("avaliacoes").select("user_id, tmdb_id, nota, atualizado_em").eq("tipo", "filme").in("tmdb_id", ids));
    const av = new Map<string, Obj>(notas.map((a: Obj) => [`${a.user_id}:${a.tmdb_id}`, a]));
    const parou = (user: string, id: number) => !(Date.parse(av.get(`${user}:${id}`)?.atualizado_em) > agora - COM_NOTA);
    const longe = (id: number) => { const n = perfis.map((p: Obj) => av.get(`${p.id}:${id}`)?.nota); return n.length === 2 && n.every((x: any) => x != null) && Math.abs(n[0] - n[1]) >= 5; };

    // discórdia: uma vez por filme, para os dois; toma o lugar do "viu"
    const brigas = [...new Set<number>(mexidas.map((a: Obj) => a.tmdb_id))].filter((id) => longe(id) && perfis.every((p: Obj) => parou(p.id, id)));
    const jaBriga = await jaSairam(brigas.flatMap((id) => perfis.map((p: Obj) => `discordia:${id}:${p.id}`)));
    let novas = 0;
    for (const id of brigas) {
      if (perfis.some((p: Obj) => jaBriga.has(`discordia:${id}:${p.id}`)) || ++novas > 3) continue; // import grande não vira enxurrada
      for (const p of perfis) {
        const o = outroDe(p.id);
        if (!(await reservar(`discordia:${id}:${p.id}`))) continue;
        enviados += await enviar(p.id, { tipo: "discordia", chave: `discordia:${id}:${p.id}`, titulo: await tituloDe("filme", id), corpo: `Vocês discordaram feio: você deu ${num(av.get(`${p.id}:${id}`)!.nota)}, ${o.nome} deu ${num(av.get(`${o.id}:${id}`)!.nota)}. Alguém precisa se explicar.`, url: `#/filme/${id}` });
      }
    }

    for (const p of perfis) {
      const o = outroDe(p.id);
      if (!o) continue;
      const prontos = diario.filter((l: Obj) => l.user_id === o.id && !longe(l.tmdb_id) && !comReview.has(`${o.id}:filme:${l.tmdb_id}`) && parou(o.id, l.tmdb_id) && Date.parse(l.criado_em) <= agora - (l.nota != null ? COM_NOTA : SEM_NOTA));
      const ja = await jaSairam(prontos.map((l: Obj) => `viu:${l.id}:${p.id}`));
      const novos = prontos.filter((l: Obj) => !ja.has(`viu:${l.id}:${p.id}`));
      if (!novos.length) continue;
      const ultimo = await ok(banco.from("avisos_entregas").select("quando").eq("user_id", p.id).like("chave", "viu:%").gte("quando", iso(agora - FOLGA)).limit(1));
      if (ultimo.length) continue; // sai junto com os próximos
      const meus: Obj[] = [];
      for (const l of novos) if (await reservar(`viu:${l.id}:${p.id}`)) meus.push(l);
      if (!meus.length) continue;
      const nomes: string[] = [];
      for (const l of meus.slice(0, 3)) nomes.push(await tituloDe("filme", l.tmdb_id));
      const l = meus[0];
      const minha = av.get(`${p.id}:${l.tmdb_id}`)?.nota;
      const aviso = meus.length === 1
        ? { titulo: nomes[0], corpo: `${l.nota != null ? `${o.nome} deu ${num(l.nota)}.` : `${o.nome} ${l.revisto ? "viu de novo" : "viu"}.`}${minha != null ? ` Você deu ${num(minha)}.` : ""}`, url: `#/filme/${l.tmdb_id}` }
        : { titulo: `${o.nome} viu ${meus.length} filmes`, corpo: `${juntar(meus.length > 3 ? [...nomes.slice(0, 2), `mais ${meus.length - 2}`] : nomes)}.`, url: "#/inicio" };
      enviados += await enviar(p.id, { tipo: "viu", chave: `viu:${l.id}:${p.id}`, ...aviso });
    }
  });

  await regra("juntos", async () => {
    const linhas = await ok(banco.from("quero_ver").select("user_id, tipo, tmdb_id").eq("juntos", true).gte("adicionado_em", inicio).lte("adicionado_em", iso(agora - MIN)));
    const chaveDe = (q: Obj) => `juntos:${q.tipo}:${q.tmdb_id}:${outroDe(q.user_id)?.id}`;
    const ja = await jaSairam(linhas.map(chaveDe));
    for (const q of linhas) {
      const p = outroDe(q.user_id);
      if (!p || ja.has(chaveDe(q)) || !(await reservar(chaveDe(q)))) continue;
      enviados += await enviar(p.id, { tipo: "juntos", chave: chaveDe(q), titulo: await tituloDe(q.tipo, q.tmdb_id), corpo: `${nomeDe(q.user_id)} pôs na lista "Queremos ver juntos".`, url: `#/${q.tipo}/${q.tmdb_id}` });
    }
  });

  return { enviados, erros };
}
