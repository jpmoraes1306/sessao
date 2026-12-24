// Avisos (notificações push) deste aparelho: episódio novo das séries acompanhadas, estreia
// marcada com "Avisar" e o símbolo do dia achado pelo outro. Quem manda é a função "avisos" no Supabase.
// No iPhone só funciona com o app instalado na tela de início (iOS 16.4 ou mais novo).
import * as nuvem from './nuvem.js';

export const suportado = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const QUIS = 'sessao:avisos'; // '1': a pessoa ativou os avisos neste aparelho; '0': desligou, ou dispensou o convite
const RECUSADO = '42501'; // o banco recusou a gravação: a linha existe e é de outra conta

const chamar = async (acao) => {
  const { data, error } = await nuvem.banco().functions.invoke('avisos', { body: { acao } });
  if (error) throw error;
  return data;
};

/** base64 "de URL" -> bytes (formato que alguns navegadores exigem na inscrição). */
function bytes(base64url) {
  const b64 = base64url.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(base64url.length / 4) * 4, '=');
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

/** Grava a inscrição na conta e apaga a anterior deste aparelho: o celular troca de inscrição sozinho,
    e a Apple continua aceitando envios para a que morreu. */
const ULTIMA = 'sessao:inscricao';
async function guardar(sub) {
  const j = sub.toJSON();
  const tabela = () => nuvem.banco().from('push_inscricoes');
  const { error } = await tabela().upsert({ endpoint: j.endpoint, chaves: j.keys, user_id: nuvem.usuario().id });
  if (error) return error;
  try {
    const velha = localStorage.getItem(ULTIMA);
    if (velha && velha !== j.endpoint && (await tabela().delete().eq('endpoint', velha)).error) return null; // tenta de novo na próxima
    localStorage.setItem(ULTIMA, j.endpoint);
  } catch { /* sem espaço ou sem internet: a velha fica lá, sem atrapalhar */ }
  return null;
}

async function inscricao() {
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}

/** 'sem-suporte' | 'bloqueado' | 'ligado' | 'desligado' */
export async function estado() {
  if (!suportado()) return 'sem-suporte';
  if (Notification.permission === 'denied') return 'bloqueado';
  try {
    const sub = await inscricao();
    if (!sub) return 'desligado';
    // O navegador está inscrito, mas a conta pode não ter a inscrição (gravação que falhou, ou outra conta
    // entrou neste aparelho): grava de novo, para "ligado" querer dizer que o aviso chega mesmo.
    const eu = nuvem.usuario()?.id;
    if (eu) {
      const error = await guardar(sub);
      if (error?.code === RECUSADO) {
        // a inscrição deste navegador está guardada na conta do outro (ele usou este aparelho e não saiu pelo botão):
        // os avisos dele continuariam chegando aqui. Desfaz a inscrição; "Ativar" cria uma nova, desta conta.
        await sub.unsubscribe().catch(() => {});
        return 'desligado';
      }
      if (error) console.warn('avisos: a inscrição deste aparelho não está na conta:', error.message);
    }
    return 'ligado';
  } catch { return 'desligado'; }
}

/** Pede a permissão ao celular. No Samsung a pergunta às vezes nunca aparece e o pedido fica sem resposta para sempre:
    depois de 5 segundos chama `aoTravar` (para a tela explicar como liberar) e segue conferindo por 3 minutos,
    assim a ativação continua sozinha quando a pessoa libera nos ajustes e volta. */
function pedirPermissao(aoTravar) {
  return new Promise((ok) => {
    let olhar; let ajuda; let limite;
    const fim = (v) => { clearInterval(olhar); clearTimeout(ajuda); clearTimeout(limite); ok(v); };
    olhar = setInterval(() => { if (Notification.permission !== 'default') fim(Notification.permission); }, 500);
    ajuda = setTimeout(() => aoTravar?.(), 5000);
    limite = setTimeout(() => fim('sem-resposta'), 180000);
    Promise.resolve(Notification.requestPermission()).then(fim, () => fim('default'));
  });
}

/** Pede a permissão, inscreve o aparelho e guarda a inscrição na conta. Devolve '' ou o texto do problema.
    No iPhone, pedir a permissão sem um toque da pessoa volta como negada mesmo quando ela já foi dada:
    só pede se ainda falta. `permitido`: quem chama acabou de receber o sim. */
export async function ligar(permitido = suportado() && Notification.permission === 'granted', aoTravar = null) {
  if (!suportado()) return 'Este navegador não recebe avisos.';
  if (!nuvem.usuario()) return 'Entre na sua conta primeiro.';
  if (!permitido) {
    const resposta = await pedirPermissao(aoTravar);
    if (resposta === 'sem-resposta') return 'O celular não respondeu ao pedido de permissão.';
    if (resposta !== 'granted') return 'A permissão de avisos foi negada.';
  }
  try {
    const { chave } = await chamar('vapid');
    const reg = await navigator.serviceWorker.ready;
    const inscrever = () => reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(chave) });
    let sub = (await reg.pushManager.getSubscription()) || await inscrever();
    let error = await guardar(sub);
    if (error?.code === RECUSADO) { // a inscrição antiga deste navegador é da outra conta: faz uma nova, desta
      await sub.unsubscribe().catch(() => {});
      sub = await inscrever();
      error = await guardar(sub);
    }
    if (error) return 'Não deu para guardar a inscrição.';
    lembrarQue('1');
    conferido = null;
    return '';
  } catch (erro) {
    console.warn('avisos:', erro);
    return `Não deu para ativar os avisos agora (${erro?.name || 'erro'}).`;
  }
}

const lembrarQue = (v) => { try { localStorage.setItem(QUIS, v); } catch { /* sem espaço */ } };
const quis = () => { try { return localStorage.getItem(QUIS); } catch { return null; } };
/** "Agora não" no convite do Início. */
export const dispensar = () => { lembrarQue('0'); conferido = null; };

/** Ao abrir o app: o celular às vezes troca ou perde a inscrição sozinho, e os avisos parariam sem ninguém saber.
    Confere, grava de novo e refaz se sumiu. Devolve true se vale convidar a pessoa a ativar neste aparelho. */
let conferido = null; // { quando, res }: o Início se redesenha várias vezes seguidas, e uma conferida a cada 10 minutos basta
export function conferir() {
  if (!nuvem.usuario()) return Promise.resolve(false);
  if (!conferido || Date.now() - conferido.quando > 6e5) conferido = { quando: Date.now(), res: conferirAgora() };
  return conferido.res;
}
async function conferirAgora() {
  if (!nuvem.usuario() || !suportado()) return false;
  const e = await estado();
  if (e === 'ligado') { if (quis() !== '1') lembrarQue('1'); return false; }
  if (e !== 'desligado') return false;
  if (quis() === '1' && Notification.permission === 'granted') return (await ligar()) !== '';
  return quis() !== '0';
}

/** `saindo`: a pessoa saiu da conta; quem entrar depois é convidado de novo. */
export async function desligar(saindo = false) {
  lembrarQue(saindo ? '' : '0');
  conferido = null;
  const sub = await inscricao();
  if (!sub) return;
  await nuvem.banco()?.from('push_inscricoes').delete().eq('endpoint', sub.endpoint);
  await sub.unsubscribe();
}

/** Espera no máximo `ms`: no iPhone, algumas destas chamadas às vezes nunca respondem. */
const ate = (promessa, ms = 12000) => {
  let t;
  return Promise.race([promessa, new Promise((_, erra) => { t = setTimeout(() => erra(new Error('demorou demais')), ms); })]).finally(() => clearTimeout(t));
};

/** Teste completo deste aparelho, etapa por etapa. `passo(texto, situacao)` recebe 'indo', 'ok' ou 'erro'.
    Refaz a inscrição do zero: a antiga pode ter morrido no aparelho sem o servidor saber.
    Devolve onde parou: 'permissao' | 'mostrar' | 'inscricao' | 'envio' | 'chegada' | '' (chegou). */
export async function testar(passo) {
  const etapa = async (nome, texto, fn, ms) => {
    passo(texto, 'indo');
    try { await ate(fn(), ms); passo(texto, 'ok'); return ''; } catch (erro) { console.warn('teste de aviso:', erro); passo(`${texto}: ${erro?.message || erro}`, 'erro'); return nome; }
  };
  const recusar = (m) => { throw new Error(m); };
  let reg;
  let chegou;
  const chegada = new Promise((ok) => { chegou = ok; });
  const ouvir = (e) => { if (String(e.data?.chegou || '').startsWith('teste:')) chegou(); };
  navigator.serviceWorker.addEventListener('message', ouvir);
  try {
    return await etapa('permissao', 'Permissão do celular', async () => { if ((await Notification.requestPermission()) !== 'granted') recusar('negada'); }, 60000)
      || await etapa('mostrar', 'Aviso 1, feito pelo próprio celular', async () => {
        reg = await navigator.serviceWorker.ready;
        await reg.showNotification('Sessão: aviso 1', { body: 'Este foi feito pelo próprio celular.', icon: 'icones/icon-192.png', tag: 'teste-local' });
      })
      || await etapa('inscricao', 'Inscrição nova', async () => {
        const velha = await reg.pushManager.getSubscription();
        if (velha) await velha.unsubscribe();
        const problema = await ligar(true);
        if (problema) recusar(problema);
        const nova = await reg.pushManager.getSubscription();
        if (velha && nova?.endpoint !== velha.endpoint) await nuvem.banco().from('push_inscricoes').delete().eq('endpoint', velha.endpoint);
      }, 25000)
      || await etapa('envio', 'Aviso 2, enviado pelo servidor', async () => { if (!(await chamar('teste')).entregues) recusar('ninguém recebeu'); }, 20000)
      || await etapa('chegada', 'Aviso 2 chegou ao celular', () => chegada, 20000);
  } finally { navigator.serviceWorker.removeEventListener('message', ouvir); }
}

/* ---------- "Avisar" numa estreia ---------- */
let marcadas = new Set(); // ids dos filmes em que você pediu aviso
let dono = null;

export const pediuAviso = (id) => marcadas.has(Number(id));

export async function alternarEstreia(meta, data) {
  const b = nuvem.banco();
  const eu = nuvem.usuario()?.id;
  if (!b || !eu) return false;
  if (marcadas.has(meta.id)) {
    const { error } = await b.from('avisos_estreia').delete().match({ user_id: eu, tmdb_id: meta.id });
    if (error) return false; // sem internet: o aviso continua ligado, e a tela diz que não deu
    marcadas.delete(meta.id);
  } else {
    marcadas.add(meta.id);
    const { error } = await b.from('avisos_estreia').upsert({ user_id: eu, tmdb_id: meta.id, titulo: meta.titulo, data });
    if (error) { marcadas.delete(meta.id); return false; }
  }
  return true;
}

nuvem.aoMudar(async () => {
  const eu = nuvem.usuario()?.id || null;
  if (eu === dono) return;
  dono = eu;
  marcadas = new Set();
  const avisar = () => { if (typeof window !== 'undefined') window.dispatchEvent(new Event('avisos:carregados')); };
  if (!eu) { avisar(); return; }
  const { data } = await nuvem.banco().from('avisos_estreia').select('tmdb_id').eq('user_id', eu);
  if (dono !== eu) return; // outra pessoa entrou enquanto a resposta vinha: os avisos dela chegam no pedido dela
  marcadas = new Set((data || []).map((x) => x.tmdb_id));
  avisar();
});
