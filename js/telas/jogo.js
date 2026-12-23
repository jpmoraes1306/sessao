// Escolha do jogo: a pessoa decide se joga o Frame do dia ou o Seis graus (pedido do João; antes eles se revezavam por
// dia). Os dois têm desafio próprio em cada rodada, e aqui aparece o que cada um já jogou. Rota: #/jogo/hoje.
import * as nuvem from '../nuvem.js';
import * as jogos from '../jogos.js';
import { esc, rodada, proximaTroca, NOME_DO_JOGO } from '../ui.js';

const JOGOS = [
  { id: 'frame', tabela: 'frame_jogadas', sobre: 'Um quadro, quatro opções, três chances.' },
  { id: 'estrelas', tabela: 'estrelas_jogadas', sobre: 'Ligue dois atores pelos filmes e séries que fizeram.' },
];

export async function abrir(el, _id, ctx) {
  const u = nuvem.usuario();
  const o = u ? nuvem.outro() : null;
  const dia = rodada();
  /** jogaram: { frame: Set de ids, estrelas: Set } ou null enquanto a conta não respondeu. */
  const desenhar = (jogaram) => {
    const situacao = (j) => {
      const s = jogaram?.[j.id];
      if (!s) return '';
      const eu = s.has(u.id); const ele = s.has(o.id);
      return eu && ele ? 'Vocês dois já jogaram' : eu ? 'Você já jogou' : ele ? `${o.nome} já jogou, falta você` : 'Ninguém jogou ainda';
    };
    el.innerHTML = `<div class="backdrop curto" style="--a:#5c4a2a;--b:#101419"></div><button class="back" data-acao="voltar" aria-label="Voltar">‹</button>
    <div class="wrap" style="gap:16px"><div class="pessoa-topo" style="margin-top:-40px"><div><div class="eyebrow">Jogo de hoje</div><h1>Qual vai ser?</h1></div></div>
      ${u && o ? `<div class="grupo">${JOGOS.map((j) => `<a class="lin" href="#/${j.id}/hoje" style="padding-top:14px;padding-bottom:14px"><span class="n"><b>${NOME_DO_JOGO[j.id]}</b><small>${j.sobre}</small><small style="color:var(--star);min-height:18px">${esc(situacao(j))}</small></span><svg class="vai" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg></a>`).join('')}</div>
      <p class="note">Escolha um ou jogue os dois. O placar é separado, e os desafios trocam ${proximaTroca()}.</p>`
    : '<div class="vazio"><b>É um jogo para os dois</b>Entre na sua conta para jogar.<div class="actions"><a class="btn small" href="#/perfil">Abrir o Perfil</a></div></div>'}</div>`;
  };
  desenhar(null);
  if (!u || !o) return;
  const b = nuvem.banco();
  const listas = await Promise.all(JOGOS.map((j) => Promise.resolve(b.from(j.tabela).select('user_id').eq('dia', dia)).catch(() => ({ data: null }))));
  if (!ctx.vivo()) return;
  desenhar(Object.fromEntries(JOGOS.map((j, i) => {
    if (!listas[i].data) return [j.id, null]; // sem internet: não afirma quem jogou
    const s = new Set(listas[i].data.map((x) => x.user_id));
    if (jogos.guardado(j.tabela, dia)) s.add(u.id);
    return [j.id, s];
  })));
}
