// Avisos de novidade do Sessão. A rotina roda a cada 30 minutos: cada regra põe avisos na fila (avisos_fila), e o envio
// tira no máximo 2 por dia para cada pessoa, entre 9h e 23h, o mais importante primeiro. A chave única impede repetição.
// Avisos diretos (episódio, comentário, símbolo, nota) não passam por aqui nem contam no limite.
// deno-lint-ignore-file no-explicit-any
import type { Aviso } from "../_comum/push.ts";

type Obj = Record<string, any>;
type Enviar = (userId: string, aviso: Aviso) => Promise<number>;
type Item = { user_id: string; tipo: string; chave: string; titulo: string; corpo: string; url: string; prioridade: number; vale_ate: string };

const HORA = 36e5, DIA = 24 * HORA;
const POR_DIA = 2;
const INTERVALO = HORA; // entre dois avisos da fila para a mesma pessoa
const LOTE_STREAMING = 25; // filmes conferidos por rodada: as listas inteiras dão a volta em menos de um dia
const SERVICOS: [string, number[]][] = [
  ["na Netflix", [8, 1796]], ["na HBO Max", [1899]], ["no Prime Video", [119, 2100]], ["no Disney+", [337]], ["na Crunchyroll", [283]],
  ["na Apple TV", [350]], ["no Globoplay", [307]], ["no Paramount+", [531]], ["na MUBI", [11]], ["no Claro tv+", [484]], ["no Looke", [47]],
];
const MESES = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];

const iso = (ms: number) => new Date(ms).toISOString();
const diaDe = (ms: number) => new Date(ms).toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" });
const horaDe = (ms: number) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "America/Sao_Paulo", hour: "2-digit", hourCycle: "h23" }).format(new Date(ms)));
const semana = (dia: string) => new Date(`${dia}T12:00:00Z`).getUTCDay(); // 0 = domingo
const maisDias = (dia: string, n: number) => new Date(Date.parse(`${dia}T12:00:00Z`) + n * DIA).toISOString().slice(0, 10);
/** Mesmo dia, n meses antes; '' quando o mês não tem esse dia. */
function mesesAntes(dia: string, n: number) {
  const [a, m, d] = dia.split("-").map(Number);
  const x = new Date(Date.UTC(a, m - 1 - n, d, 12));
  return x.getUTCDate() === d ? x.toISOString().slice(0, 10) : "";
}
const fimDoDia = (dia: string) => iso(Date.parse(`${dia}T23:59:59-03:00`));
const num = (n: any) => String(Math.round(Number(n) * 10) / 10).replace(".", ",");
const curta = (dia: string) => `${dia.slice(8, 10)}/${dia.slice(5, 7)}`;
const juntar = (l: string[]) => (l.length < 2 ? l.join("") : `${l.slice(0, -1).join(", ")} e ${l[l.length - 1]}`);
const minutos = (n: number) => (n >= 60 ? `${Math.floor(n / 60)}h${n % 60 ? String(n % 60).padStart(2, "0") : ""}` : `${n} min`);

const epoca = (ano: number) => ano >= 2020 ? "Ainda está fresco na memória do mundo." : ano >= 2010 ? "O streaming já rondava as salas quando apareceu."
  : ano >= 2000 ? "O século ainda era novo, e o DVD reinava." : ano >= 1990 ? "Alguém rebobinou esta fita antes de devolver."
  : ano >= 1970 ? "Do tempo em que o telefone tinha fio." : "Quem viu na estreia já contou aos netos.";
const CLIMA: Record<string, string> = {
  "Ação": "Ninguém fica parado por muito tempo.", "Aventura": "Alguém vai longe demais de casa.", "Animação": "Nada ali existiu, e tudo se mexe.",
  "Comédia": "A desgraça alheia rende risada.", "Crime": "Alguém fez, e alguém sabe.", "Documentário": "Ninguém ali está fingindo, em tese.",
  "Drama": "Ninguém sai inteiro.", "Família": "Cabe todo mundo no sofá.", "Fantasia": "As regras do mundo são outras.", "História": "Aconteceu, mais ou menos assim.",
  "Terror": "Melhor não olhar atrás da porta.", "Música": "Alguém canta o que não consegue dizer.", "Mistério": "A resposta estava à vista.",
  "Romance": "Dois é pouco ou é demais.", "Ficção científica": "O futuro chega antes da hora.", "Suspense": "O silêncio dura demais.",
  "Guerra": "Quem volta não volta igual.", "Faroeste": "A cidade é pequena para dois.",
};

export const deMadrugada = (ms = Date.now()) => horaDe(ms) < 9 || horaDe(ms) >= 23;

export async function ideias(banco: any, enviar: Enviar) {
  const agora = Date.now();
  const hoje = diaDe(agora);
  const hora = horaDe(agora);
  if (deMadrugada(agora)) return { fora: true };

  const ok = async (pedido: PromiseLike<Obj>): Promise<any> => {
    const { data, error } = await pedido;
    if (error) throw new Error(`banco: ${error.message}`);
    return data;
  };
  /** Lê a tabela inteira, de mil em mil linhas. */
  const tudo = async (consulta: () => any): Promise<Obj[]> => {
    const linhas: Obj[] = [];
    for (let i = 0; ; i += 1000) {
      const parte = await ok(consulta().range(i, i + 999));
      linhas.push(...parte);
      if (parte.length < 1000) return linhas;
    }
  };
  const chaveTmdb = (await ok(banco.from("segredos").select("valor").eq("nome", "tmdb")))[0]?.valor;
  const tmdb = async (caminho: string, params: Obj = {}) => {
    const r = await fetch(`https://api.themoviedb.org/3/${caminho}?${new URLSearchParams({ language: "en-US", ...params, api_key: chaveTmdb })}`);
    if (!r.ok) throw new Error(`tmdb ${caminho}: ${r.status}`);
    return r.json();
  };

  const [perfis, quero, avaliacoes, config] = await Promise.all([
    ok(banco.from("perfis").select("id, nome, streamings, avisos_desligados").eq("ativo", true)),
    tudo(() => banco.from("quero_ver").select("user_id, tipo, tmdb_id, juntos, adicionado_em").order("tmdb_id").order("user_id").order("juntos")),
    tudo(() => banco.from("avaliacoes").select("user_id, tipo, tmdb_id, visto, nota, atualizado_em").order("tmdb_id").order("user_id").order("tipo")),
    ok(banco.from("config_servidor").select("valor").eq("nome", "avisos_desde")),
  ]);
  const desde = Date.parse(config[0]?.valor || iso(agora));
  const outroDe = (id: string) => perfis.find((p: Obj) => p.id !== id);
  const quer = (p: Obj, tipo: string) => !(p.avisos_desligados || []).includes(tipo);
  const av = new Map(avaliacoes.map((a) => [`${a.user_id}:${a.tipo}:${a.tmdb_id}`, a]));
  const doisViram = (id: number) => perfis.every((p: Obj) => av.get(`${p.id}:filme:${id}`)?.visto);
  const juntos = quero.filter((q) => q.juntos);
  const filmesJuntos = [...new Set<number>(juntos.filter((q) => q.tipo === "filme").map((q) => q.tmdb_id))];
  const listaDe = (id: string) => new Set<number>(quero.filter((q) => q.tipo === "filme" && !q.juntos && q.user_id === id).map((q) => q.tmdb_id));
  const listas = new Map<string, Set<number>>(perfis.map((p: Obj) => [p.id, listaDe(p.id)]));
  const nosDois = [...(listas.get(perfis[0]?.id) || [])].filter((id) => perfis.length > 1 && listas.get(perfis[1].id)!.has(id));
  const emAlguma = [...new Set([...listas.values()].flatMap((s) => [...s]))];
  /** Está no Quero ver da pessoa ou na lista dos dois, e ela ainda não viu. */
  const esperando = (user: string, id: number) => (listas.get(user)!.has(id) || filmesJuntos.includes(id)) && !av.get(`${user}:filme:${id}`)?.visto;

  const resumos = new Map<string, Obj>();
  const carregar = async (tipo: string, ids: number[]) => {
    const faltam = [...new Set(ids)].filter((id) => !resumos.has(`${tipo}:${id}`));
    for (let i = 0; i < faltam.length; i += 200) {
      for (const r of await ok(banco.from("cache_titulos").select("tmdb_id, resumo").eq("tipo", tipo).in("tmdb_id", faltam.slice(i, i + 200)))) resumos.set(`${tipo}:${r.tmdb_id}`, r.resumo);
    }
  };
  const resumo = (tipo: string, id: number): Obj => resumos.get(`${tipo}:${id}`) || {};
  const nomeDe = async (tipo: string, id: number) => { await carregar(tipo, [id]); return resumo(tipo, id).titulo || ""; };

  const fila: Item[] = [];
  const por = (user: string, tipo: string, chave: string, titulo: string, corpo: string, url: string, prioridade: number, validade: string) => {
    if (titulo && quer(perfis.find((p: Obj) => p.id === user), tipo)) fila.push({ user_id: user, tipo, chave: `${chave}:${user}`, titulo, corpo, url, prioridade, vale_ate: validade });
  };
  const erros: string[] = [];
  /** Uma regra que falha não derruba as outras. */
  const regra = async (nome: string, fn: () => Promise<void>) => { try { await fn(); } catch (e) { erros.push(nome); console.error(`regra ${nome}:`, String(e)); } };
  /** Regra que roda uma vez por período (dia ou semana), a partir de uma hora. Se falhar, tenta na próxima rodada. */
  const umaVez = (nome: string, cond: boolean, fn: () => Promise<void>) => regra(nome, async () => {
    const chave = `regra:${nome}:${hoje}`;
    if (!cond || (await ok(banco.from("avisos_enviados").select("chave").eq("chave", chave))).length) return;
    await fn();
    await ok(banco.from("avisos_enviados").upsert({ chave }));
  });

  // 1. estreia (amanhã ou hoje) de filme das listas
  await umaVez("estreia", true, async () => {
    for (const [dia, quando] of [[maisDias(hoje, 1), "Estreia amanhã"], [hoje, "Estreia hoje"]]) {
      const ids = new Set<number>();
      for (let p = 1; p <= 4; p++) {
        const d = await tmdb("discover/movie", { region: "BR", with_release_type: "2|3", "release_date.gte": dia, "release_date.lte": dia, page: String(p) });
        for (const f of d.results || []) ids.add(f.id);
        if (p >= (d.total_pages || 1)) break;
      }
      const sinos = dia === hoje ? await ok(banco.from("avisos_estreia").select("user_id, tmdb_id").eq("data", dia)) : [];
      const naVespera = dia === hoje ? await ok(banco.from("avisos_fila").select("chave").eq("tipo", "estreia").gte("enviado_em", iso(agora - 2 * DIA))) : [];
      for (const p of perfis) for (const id of ids) {
        if (!esperando(p.id, id) || naVespera.some((x: Obj) => x.chave === `estreia:${maisDias(dia, -1)}:${id}:${p.id}`) || sinos.some((s: Obj) => s.user_id === p.id && s.tmdb_id === id)) continue;
        por(p.id, "estreia", `estreia:${hoje}:${id}`, await nomeDe("filme", id), `${quando} nos cinemas. Está ${listas.get(p.id)!.has(id) ? "no seu Quero ver" : "na lista de vocês"}.`, `#/filme/${id}`, 2, fimDoDia(hoje));
      }
    }
  });

  // 2. chegou no streaming: a primeira conferida de cada filme só anota onde ele já está
  await regra("streaming", async () => {
    const ids = [...new Set([...emAlguma, ...filmesJuntos])].filter((id) => perfis.some((p: Obj) => esperando(p.id, id)));
    const antes = new Map((await tudo(() => banco.from("streaming_filmes").select("*").order("tmdb_id"))).map((x) => [x.tmdb_id, x]));
    const vez = ids.filter((id) => !antes.has(id) || Date.parse(antes.get(id)!.conferido_em) < agora - 20 * HORA)
      .sort((a, b) => (Date.parse(antes.get(a)?.conferido_em) || 0) - (Date.parse(antes.get(b)?.conferido_em) || 0)).slice(0, LOTE_STREAMING);
    for (const id of vez) {
      const br = (await tmdb(`movie/${id}/watch/providers`)).results?.BR || {};
      const la = [...new Set<number>([...(br.flatrate || []), ...(br.free || []), ...(br.ads || [])].map((x: Obj) => x.provider_id))];
      const ja: number[] | undefined = antes.get(id)?.servicos;
      const novos = ja ? SERVICOS.filter(([, s]) => s.some((i) => la.includes(i)) && !s.some((i) => ja.includes(i))) : [];
      for (const p of novos.length ? perfis : []) {
        if (!esperando(p.id, id)) continue;
        const meus = (p.streamings || []).length ? novos.filter(([, s]) => s.some((i) => p.streamings.includes(i))) : novos; // sem nenhum marcado: vale qualquer um
        if (meus.length) por(p.id, "streaming", `streaming:${id}:${meus[0][1][0]}`, await nomeDe("filme", id), `Chegou ${juntar(meus.map(([n]) => n))}. Está ${listas.get(p.id)!.has(id) ? "no seu Quero ver" : "na lista de vocês"}.`, `#/filme/${id}`, 3, iso(agora + 3 * DIA));
      }
      if (fila.length) await gravar(); // o aviso entra na fila antes de o serviço ser anotado: se cair no meio, não se perde
      await ok(banco.from("streaming_filmes").upsert({ tmdb_id: id, servicos: [...new Set([...(ja || []), ...la])], conferido_em: iso(agora) }));
    }
  });

  // 3 e 7. o outro viu (e discórdia). Espera 15 minutos: a pessoa pode estar ajustando a nota
  await regra("viu", async () => {
    const pares = new Set<string>();
    for (const a of avaliacoes) {
      if (a.nota == null || a.tipo !== "filme" || Date.parse(a.atualizado_em) < Math.max(desde, agora - DIA) || Date.parse(a.atualizado_em) > agora - 15 * 6e4) continue;
      const o = outroDe(a.user_id);
      const dele = o && av.get(`${o.id}:filme:${a.tmdb_id}`);
      if (dele?.nota == null || Math.abs(a.nota - dele.nota) < 5) continue;
      pares.add(`${a.user_id}:${a.tmdb_id}`);
      if (pares.size > 3) break; // import grande: não vira enxurrada
      const titulo = await nomeDe("filme", a.tmdb_id);
      for (const [p, meu, outra] of [[outroDe(a.user_id), dele.nota, a.nota], [perfis.find((x: Obj) => x.id === a.user_id), a.nota, dele.nota]]) {
        por(p.id, "discordia", `discordia:${a.tmdb_id}`, titulo, `Vocês discordaram feio: você deu ${num(meu)}, ${outroDe(p.id).nome} deu ${num(outra)}. Alguém precisa se explicar.`, `#/filme/${a.tmdb_id}`, 3, iso(agora + 2 * DIA));
      }
    }
    const linhas = await ok(banco.from("diario").select("id, user_id, tmdb_id, nota, revisto, origem, criado_em").eq("tipo", "filme").neq("origem", "letterboxd")
      .gte("criado_em", iso(Math.max(desde, agora - 30 * HORA))).lte("criado_em", iso(agora - 15 * 6e4)).order("id"));
    for (const p of perfis) {
      const o = outroDe(p.id);
      if (!o) continue;
      // sem nota ainda: espera até 20 horas por ela
      const novos = linhas.filter((l: Obj) => l.user_id === o.id && !pares.has(`${o.id}:${l.tmdb_id}`) && !pares.has(`${p.id}:${l.tmdb_id}`) && (l.nota != null || Date.parse(l.criado_em) < agora - 20 * HORA));
      for (const l of novos) {
        const minha = av.get(`${p.id}:filme:${l.tmdb_id}`)?.nota;
        const fez = l.nota != null ? `${o.nome} deu ${num(l.nota)}.` : `${o.nome} ${l.revisto ? "viu de novo" : "viu"}.`;
        por(p.id, "viu", `viu:${l.id}`, await nomeDe("filme", l.tmdb_id), `${fez}${minha != null ? ` Você deu ${num(minha)}.` : listas.get(p.id)!.has(l.tmdb_id) ? " Está no seu Quero ver." : ""}`, `#/filme/${l.tmdb_id}`, 4, iso(agora + DIA));
      }
    }
  });

  // 4. entrou na lista dos dois
  await regra("juntos", async () => {
    for (const q of juntos) {
      if (Date.parse(q.adicionado_em) < Math.max(desde, agora - 2 * DIA)) continue;
      const o = outroDe(q.user_id);
      if (o) por(o.id, "juntos", `juntos:${q.tipo}:${q.tmdb_id}`, await nomeDe(q.tipo, q.tmdb_id), `${outroDe(o.id).nome} pôs na lista "Queremos ver juntos".`, `#/${q.tipo}/${q.tmdb_id}`, 3, iso(agora + 2 * DIA));
    }
  });

  // 5. véspera da terça: o que está em cartaz e interessa
  await umaVez("terca", semana(hoje) === 1 && hora >= 18, async () => {
    const cartaz = new Set<number>();
    for (let p = 1; p <= 3; p++) for (const f of (await tmdb("movie/now_playing", { region: "BR", page: String(p) })).results || []) cartaz.add(f.id);
    const [lista, qual] = ([[filmesJuntos, "da lista de vocês"], [nosDois, "do Quero ver dos dois"], [emAlguma, "das listas de vocês"]] as [number[], string][])
      .map(([l, q]) => [l.filter((id) => cartaz.has(id) && !doisViram(id)), q] as [number[], string]).find(([l]) => l.length) || [[], ""];
    if (!lista.length) return;
    await carregar("filme", lista);
    const nomes = lista.map((id) => resumo("filme", id)).filter((r) => r.titulo).sort((a, b) => (b.pop || 0) - (a.pop || 0)).slice(0, 3).map((r) => r.titulo);
    for (const p of perfis) por(p.id, "terca", `terca:${hoje}`, "Amanhã é terça", `Em cartaz, ${qual}: ${juntar(nomes)}.`, "#/inicio", 2, fimDoDia(hoje));
  });

  // 6. neste dia: há um ano (ou mais); sem isso, há seis meses, só se a pessoa gostou muito
  await umaVez("nestedia", hora >= 10, async () => {
    for (const p of perfis) {
      const datas = [12, 24, 36, 48, 60, 6].map((m) => [m, mesesAntes(hoje, m)] as [number, string]).filter(([, d]) => d);
      const linhas = await ok(banco.from("diario").select("tmdb_id, data, nota").eq("user_id", p.id).eq("tipo", "filme").in("data", datas.map(([, d]) => d)));
      for (const [m, d] of datas) {
        const l = linhas.filter((x: Obj) => x.data === d && x.nota != null && (m > 6 || x.nota >= 8)).sort((a: Obj, b: Obj) => b.nota - a.nota)[0];
        if (!l) continue;
        const tempo = m === 6 ? "Há seis meses" : m === 12 ? "Há um ano" : `Há ${m / 12} anos`;
        por(p.id, "nestedia", `nestedia:${hoje}`, await nomeDe("filme", l.tmdb_id), `${tempo} você via este filme e dava ${num(l.nota)}. Ainda daria?`, `#/filme/${l.tmdb_id}`, 6, fimDoDia(hoje));
        break;
      }
    }
  });

  // 8. o outro jogou e você não: três horas antes de a rodada trocar (meio-dia e meia-noite)
  await regra("jogo", async () => {
    if (hora !== 9 && hora !== 21) return;
    const rodada = hoje + (hora >= 12 ? "b" : "");
    const [fr, es] = await Promise.all([
      ok(banco.from("frame_jogadas").select("user_id, acertou").eq("dia", rodada)), ok(banco.from("estrelas_jogadas").select("user_id, conseguiu").eq("dia", rodada)),
    ]);
    for (const p of perfis) {
      const o = outroDe(p.id);
      if (!o || [...fr, ...es].some((j: Obj) => j.user_id === p.id)) continue;
      const f = fr.find((j: Obj) => j.user_id === o.id);
      const e = es.find((j: Obj) => j.user_id === o.id);
      if (!f && !e) continue;
      const fez = f?.acertou ? "acertou o Frame do dia" : e?.conseguiu ? "fechou o Seis graus" : `errou ${f ? "o Frame do dia" : "o Seis graus"}. Dá para passar na frente`;
      por(p.id, "jogo", `jogo:${rodada}`, "Sua vez de jogar", `${o.nome} ${fez}. O desafio troca ${hora === 9 ? "ao meio-dia" : "à meia-noite"}.`, "#/jogo/hoje", 4, iso(Date.parse(`${hoje}T${hora === 9 ? "11:45" : "23:00"}:00-03:00`)));
    }
  });

  // 9. charada sobre o filme do dia (a mesma escolha que o app faz, em js/telas/inicio.js), às quartas
  await umaVez("enigma", semana(hoje) === 3 && hora >= 12, async () => {
    const grupo = [filmesJuntos, nosDois, emAlguma].map((l) => l.filter((id) => !doisViram(id)).sort((a, b) => a - b)).find((l) => l.length);
    if (!grupo) return;
    const id = grupo[(Math.floor(Date.parse(`${hoje}T12:00:00Z`) / DIA) * 13) % grupo.length];
    await carregar("filme", [id]);
    const r = resumo("filme", id);
    if (!r.titulo || !r.ano) return;
    const clima = (r.generos || []).map((g: string) => CLIMA[g]).find(Boolean) || "";
    const assina = r.diretores?.[0]?.nome ? ` Quem dirigiu assina ${r.diretores[0].nome.split(/\s+/).map((x: string) => `${x[0].toUpperCase()}.`).join(" ")}` : "";
    for (const p of perfis) por(p.id, "enigma", `enigma:${id}`, "Que filme é o de hoje?", `${epoca(r.ano)} ${clima}${assina}`.replace(/\s+/g, " ").trim(), "#/inicio", 7, fimDoDia(hoje));
  });

  // 10 e 11. série parada (às quintas) e temporada nova com data
  await umaVez("series", hora >= 11, async () => {
    const segue = await ok(banco.from("series_acompanhadas").select("user_id, serie_id"));
    const vistos = await tudo(() => banco.from("episodios_vistos").select("user_id, serie_id, temporada, episodio, data").order("serie_id").order("user_id").order("temporada").order("episodio"));
    for (const id of new Set<number>(segue.map((s: Obj) => s.serie_id))) {
      const s = await tmdb(`tv/${id}`, { append_to_response: "aggregate_credits" });
      const donos = perfis.filter((p: Obj) => segue.some((x: Obj) => x.serie_id === id && x.user_id === p.id));
      const n = s.next_episode_to_air;
      const u = s.last_episode_to_air;
      for (const p of donos) {
        if (n?.episode_number === 1 && n.air_date > hoje) por(p.id, "temporada", `temporada:${id}:${n.season_number}`, s.name, `A temporada ${n.season_number} estreia em ${curta(n.air_date)}${n.air_date.slice(0, 4) !== hoje.slice(0, 4) ? `/${n.air_date.slice(0, 4)}` : ""}.`, `#/serie/${id}`, 4, iso(agora + 5 * DIA));
        const eps = vistos.filter((e) => e.user_id === p.id && e.serie_id === id && e.temporada > 0);
        if (semana(hoje) !== 4 || !eps.length || !u) continue;
        const ultimo = eps.map((e) => e.data).sort().pop() as string;
        const parada = Math.round((Date.parse(hoje) - Date.parse(ultimo)) / DIA);
        const emDia = eps.some((e) => e.temporada > u.season_number || (e.temporada === u.season_number && e.episodio >= u.episode_number));
        if (emDia || parada < 21 || parada > 90) continue;
        const quem = (s.aggregate_credits?.cast?.[0]?.roles?.[0]?.character || "").split(/ \/ |,/)[0].trim();
        por(p.id, "parada", `parada:${id}:${ultimo}`, s.name, `${quem && !/^self\b/i.test(quem) ? `${quem} está esperando` : "A série está esperando"} há ${Math.floor(parada / 7)} semanas.`, `#/serie/${id}`, 6, fimDoDia(hoje));
      }
    }
  });

  // 12. sexta à noite: um filme de até 2h10 que os dois ainda não viram, o mesmo para os dois
  await umaVez("sexta", semana(hoje) === 5 && hora >= 19, async () => {
    const ja = new Set((await tudo(() => banco.from("avisos_fila").select("url").eq("tipo", "sexta").order("id"))).map((x) => x.url));
    for (const [l, onde] of [[filmesJuntos, "Está na lista de vocês."], [nosDois, "Está no Quero ver dos dois."], [emAlguma, "Está no Quero ver de um de vocês."]] as [number[], string][]) {
      await carregar("filme", l);
      const bons = l.filter((id) => { const d = resumo("filme", id).duracao; return !perfis.some((p: Obj) => av.get(`${p.id}:filme:${id}`)?.visto) && d >= 60 && d <= 130 && !ja.has(`#/filme/${id}`); }).sort((a, b) => a - b);
      if (!bons.length) continue;
      const id = bons[(Math.floor(Date.parse(hoje) / DIA) * 31) % bons.length];
      const r = resumo("filme", id);
      for (const p of perfis) por(p.id, "sexta", `sexta:${hoje}`, "Sexta à noite", `${r.titulo}, ${minutos(r.duracao)}. ${onde}`, `#/filme/${id}`, 2, fimDoDia(hoje));
      return;
    }
  });

  // 13. resumo do mês que acabou, no dia 1º
  await umaVez("mes", hoje.endsWith("-01") && hora >= 10, async () => {
    const mes = maisDias(hoje, -1).slice(0, 7);
    const linhas = await tudo(() => banco.from("diario").select("user_id, tmdb_id, nota").eq("tipo", "filme").gte("data", `${mes}-01`).lt("data", hoje).order("id"));
    for (const p of perfis) {
      const meus = linhas.filter((l) => l.user_id === p.id);
      if (!meus.length) continue;
      const notas = meus.filter((l) => l.nota != null);
      const melhor = [...notas].sort((a, b) => b.nota - a.nota)[0];
      const o = outroDe(p.id);
      const dele = linhas.filter((l) => l.user_id === o?.id).length;
      const filmes = (n: number) => `${n} filme${n > 1 ? "s" : ""}`;
      por(p.id, "mes", `mes:${mes}`, `Seu mês de ${MESES[Number(mes.slice(5)) - 1]}`,
        `${filmes(meus.length)}${notas.length ? `, média ${num(notas.reduce((s, l) => s + Number(l.nota), 0) / notas.length)}` : ""}.${melhor ? ` O melhor: ${await nomeDe("filme", melhor.tmdb_id)}.` : ""}${o ? ` ${o.nome} ${dele ? `viu ${dele}` : "não viu nenhum"}.` : ""}`, "#/diario", 1, iso(agora + 2 * DIA));
    }
  });

  /** Põe na fila o que as regras juntaram; chave que já existe (mesmo aviso) fica como está. */
  async function gravar() {
    if (!fila.length) return;
    await ok(banco.from("avisos_fila").upsert(fila, { onConflict: "chave", ignoreDuplicates: true }));
    fila.length = 0;
  }
  await gravar();

  // envio: até 2 por dia para cada pessoa, com pelo menos uma hora entre eles
  // o segundo do dia fica para a noite (segunda e sexta, depois dos avisos daquela noite); os menos importantes, para a tarde
  const limite = hora < ([1, 5].includes(semana(hoje)) ? 19 : 17) ? 1 : POR_DIA;
  let enviados = 0;
  const inicioDoDia = iso(Date.parse(`${hoje}T00:00:00-03:00`));
  for (const p of perfis) {
    const hojeJa = await ok(banco.from("avisos_fila").select("enviado_em").eq("user_id", p.id).gte("prioridade", 1).gte("enviado_em", inicioDoDia));
    const espera = await ok(banco.from("avisos_fila").select("*").eq("user_id", p.id).is("enviado_em", null).gte("vale_ate", iso(agora)).order("prioridade").order("id"));
    const cabe = hojeJa.length < limite && !hojeJa.some((x: Obj) => Date.parse(x.enviado_em) > agora - INTERVALO);
    const novidade = cabe && espera.find((x: Obj) => x.prioridade > 0 && quer(p, x.tipo) && (x.prioridade < 6 || hora >= 12));
    // prioridade 0: comentário ou símbolo que chegou de madrugada; sai sempre
    for (const a of [...espera.filter((x: Obj) => x.prioridade === 0), ...(novidade ? [novidade] : [])]) {
      // reserva antes de mandar: duas rodadas ao mesmo tempo não mandam o mesmo aviso
      const meu = await ok(banco.from("avisos_fila").update({ enviado_em: iso(agora) }).eq("id", a.id).is("enviado_em", null).select("id"));
      if (meu.length) enviados += await enviar(p.id, { tipo: a.tipo, chave: a.chave, titulo: a.titulo, corpo: a.corpo, url: a.url });
    }
  }
  return { enviados, erros };
}
