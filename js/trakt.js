// Ligação com o Trakt (que o Stremio avisa do que foi visto) e os lembretes de nota.
// Quem lê o Trakt e grava no Diário é a função "trakt" no Supabase; aqui ficam só os pedidos e as perguntas.
import * as nuvem from './nuvem.js';
import * as dados from './dados.js';

/** acao: 'estado' | 'ligar' | 'confirmar' | 'desligar' */
export async function pedir(acao) {
  const { data, error } = await nuvem.banco().functions.invoke('trakt', { body: { acao } });
  if (error) throw error;
  return data;
}

/** Filmes esperando nota ("terminou") ou resposta ("parou"): [{ id, motivo, dia, resumo }], do mais novo para o mais antigo. */
export async function lembretes() {
  const b = nuvem.usuario() ? nuvem.banco() : null;
  if (!b) return [];
  const { data, error } = await b.from('lembretes_nota').select('tmdb_id, motivo, visto_em, perguntar_em')
    .is('resolvido_em', null).lte('perguntar_em', new Date().toISOString()).order('visto_em', { ascending: false }).limit(10);
  if (error || !data.length) return [];
  // o servidor marcou como visto depois da última leitura da conta: atualiza a cópia antes de a pessoa dar a nota
  if (data.some((l) => l.motivo === 'terminou' && !dados.titulo('filme', l.tmdb_id).visto)) await dados.sincronizar();
  const comNota = data.filter((l) => dados.titulo('filme', l.tmdb_id).nota != null);
  comNota.forEach((l) => responder(l.tmdb_id));
  const abertos = data.filter((l) => !comNota.includes(l));
  const info = await dados.resumos(abertos.map((l) => ({ tipo: 'filme', tmdb_id: l.tmdb_id })));
  return abertos.map((l) => ({
    id: l.tmdb_id, motivo: l.motivo, resumo: info.get(`filme:${l.tmdb_id}`) || {},
    dia: new Date(l.visto_em).toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' }),
  }));
}

/** Respondeu (deu nota, terminou, ainda não): a pergunta sai da tela. */
export async function responder(id) {
  const { error } = await nuvem.banco().from('lembretes_nota').update({ resolvido_em: new Date().toISOString() }).match({ user_id: nuvem.usuario().id, tmdb_id: id });
  return !error;
}

/** "Terminei": entra no Diário no dia em que foi visto. */
export async function terminei({ id, dia, resumo }) {
  const { nota, ...r } = resumo; // no resumo, "nota" é a do TMDB; a da pessoa ainda não existe
  return (await dados.registrarSessao({ ...r, tipo: 'filme', id, tmdb: nota || 0 }, dia, !!dados.titulo('filme', id).visto)) && responder(id);
}
