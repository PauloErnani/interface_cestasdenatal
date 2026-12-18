/**
 * Backend do sistema "Cestas de Natal – Posto Os Mensageiros"
 * Implante como: Implantar > Nova implantação > App da Web
 *   Executar como: Eu | Quem pode acessar: Qualquer pessoa
 * Cole a URL /exec em ⚙ Configurações do app, junto com o mesmo TOKEN definido abaixo.
 *
 * Ações usadas pelo app da equipe (exigem TOKEN): rev, read, patch, excluir, expand, chaves (e ping para teste).
 * Ações do modo voluntário (exigem rota + chave da rota, ou fam + chave da família; nunca o TOKEN): rota, baixa.
 */
const CFG = {
  CADASTRO: 'Cadastro 2026',
  ROTAS: 'Rotas',
  // OBRIGATÓRIO: a planilha tem nomes e datas de nascimento de crianças. Sem token, o Web App recusa tudo.
  // Use uma frase longa e difícil de adivinhar, e informe a mesma no app (⚙).
  TOKEN: '',
  // OBRIGATÓRIO para os links dos voluntários. Diferente do TOKEN e nunca informado no app.
  // Cada rota recebe a chave HMAC-SHA256(SEGREDO, "rota:N"). Trocar o SEGREDO invalida todos os links já enviados.
  SEGREDO: '',
  // Data de referência para calcular a faixa dos kits no modo voluntário
  REF: '2026-12-24',
  // Aba criada automaticamente (no fim da planilha) para os "infortúnios ocultos" registrados pelos voluntários
  INFORT: 'Infortúnios 2026'
};

// Colunas que o app pode gravar. Células com fórmula são sempre preservadas.
// "Participa em 2026" e "Voluntário / carro" são calculadas na planilha e não entram aqui.
const WRITABLE = ['Status 2026', 'Frequenta o Posto', 'Prioridade', 'Confirmação WhatsApp', 'Observações',
  'Nome do responsável', 'Telefone (WhatsApp, 11 dígitos)', 'Setor', 'Rua', 'Quadra', 'Lote', 'Complemento / referência',
  'Latitude', 'Longitude', 'Link de localização informado', 'Rota 2026', 'Ordem na rota',
  'Entregue 2026', 'Motivo da não entrega', 'Entregue em', 'Baixa por'].concat(range9_());
// Colunas que o app usa e que são criadas no fim da aba se ainda não existirem
const EXTRA = range9_().filter(k => /^Sexo /.test(k)).concat(['Entregue em', 'Baixa por', 'Atualizado em', 'Atualizado por']);
function range9_() { const a = []; for (let i = 1; i <= 9; i++) a.push('Nome ' + i, 'Nascimento ' + i, 'Sexo ' + i); return a; }

function doGet(e) { return out_(handle_(e.parameter || {})); }
function doPost(e) {
  let b = {};
  try { b = JSON.parse(e.postData.contents); } catch (x) { return out_({ ok: false, error: 'JSON inválido' }); }
  return out_(handle_(b));
}
function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

function handle_(p) {
  try {
    // Modo voluntário: a chave da rota dá acesso só às famílias daquela rota;
    // a chave de uma família (entrega avulsa) dá acesso só àquela família, qualquer que seja a rota.
    if (p.action === 'rota' || p.action === 'baixa') {
      if (!CFG.SEGREDO || CFG.SEGREDO === CFG.TOKEN) return { ok: false, error: 'Defina o SEGREDO no Code.gs (diferente do TOKEN)' };
      const fam = String(p.fam == null ? '' : p.fam).trim();
      const n = fam ? famOk_(fam, p.k) : rotaOk_(p.rota, p.k);   // número = rota; texto = ID da família
      if (!n) return { ok: false, invalid: true, error: 'Link inválido' };
      if (p.action === 'rota') return Object.assign({ ok: true }, typeof n === 'number' ? rota_(n) : fam_(n));
      const lock = LockService.getScriptLock(); lock.waitLock(20000);
      try {
        const arr = x => Array.isArray(x) ? x : [];
        return baixa_(n, arr(p.items), String(p.user || '').trim().slice(0, 60), arr(p.inf), arr(p.infDel));
      } finally { lock.releaseLock(); }
    }
    if (!CFG.TOKEN) return { ok: false, error: 'Defina o TOKEN no Code.gs antes de usar o app' };
    if (p.token !== CFG.TOKEN) return { ok: false, error: 'Token inválido' };
    switch (p.action) {
      case 'ping': return { ok: true };
      case 'chaves': return Object.assign({ ok: true }, chaves_());
      case 'rev': return { ok: true, rev: rev_() };
      case 'read': return { ok: true, rev: rev_(), cadastro: readCadastro_(), rotas: readRotas_(), infortunios: readInf_(0) };
      case 'expand': return Object.assign({ ok: true }, expand_(p.url));
      case 'patch': {
        const lock = LockService.getScriptLock(); lock.waitLock(20000);
        try { return patch_(p.items || [], p.rotas || [], String(p.user || '').slice(0, 60)); } finally { lock.releaseLock(); }
      }
      case 'excluir': {
        const lock = LockService.getScriptLock(); lock.waitLock(20000);
        try { return excluir_(String(p.ID || ''), p.nome); } finally { lock.releaseLock(); }
      }
      default: return { ok: false, error: 'Ação desconhecida' };
    }
  } catch (err) { return { ok: false, error: String(err) }; }
}

/* ---------- Revisão: muda a cada gravação (pelo app ou direto na planilha) ---------- */
function rev_() { return PropertiesService.getScriptProperties().getProperty('rev') || '0'; }
function bump_() { const p = PropertiesService.getScriptProperties(), n = String((+p.getProperty('rev') || 0) + 1); p.setProperty('rev', n); return n; }
/** Gatilho simples: edição feita direto na planilha avisa o app na próxima consulta. */
function onEdit(e) { try { bump_(); } catch (x) {} }

/* ---------- Leitura ---------- */
/** Acha a linha de cabeçalho (nas 8 primeiras linhas) que contém `key`. */
function header_(sh, key) {
  const n = Math.min(8, sh.getLastRow()), lc = sh.getLastColumn();
  const vals = sh.getRange(1, 1, n, lc).getValues();
  for (let r = 0; r < n; r++) if (vals[r].map(String).indexOf(key) > -1) return { row: r + 1, names: vals[r].map(String) };
  throw new Error('Cabeçalho "' + key + '" não encontrado em ' + sh.getName());
}
let TZ_ = null;
function tz_() { return TZ_ || (TZ_ = SpreadsheetApp.getActive().getSpreadsheetTimeZone()); }
function iso_(d) { return Utilities.formatDate(d, tz_(), 'yyyy-MM-dd'); }
/** Datas viram yyyy-MM-dd; data com hora (ex.: "Entregue em", que a planilha converte em data) mantém a hora. */
function cell_(v) {
  if (!(v instanceof Date)) return v;
  const t = Utilities.formatDate(v, tz_(), 'HH:mm:ss');
  return iso_(v) + (t === '00:00:00' ? '' : ' ' + t);
}
function toObj_(names, r) { const o = {}; names.forEach((k, i) => { if (k) o[k] = cell_(r[i]); }); return o; }

function readCadastro_() {
  const sh = SpreadsheetApp.getActive().getSheetByName(CFG.CADASTRO), h = header_(sh, 'ID');
  const n = sh.getLastRow() - h.row; if (n < 1) return [];
  const id = h.names.indexOf('ID');
  return sh.getRange(h.row + 1, 1, n, h.names.length).getValues().filter(r => r[id] !== '').map(r => toObj_(h.names, r));
}
function readRotas_() {
  const sh = SpreadsheetApp.getActive().getSheetByName(CFG.ROTAS), h = header_(sh, 'Rota');
  const n = sh.getLastRow() - h.row; if (n < 1) return [];
  const c = h.names.indexOf('Rota');
  return sh.getRange(h.row + 1, 1, n, h.names.length).getValues()
    .filter(r => r[c] !== '' && !isNaN(+r[c])).map(r => toObj_(h.names, r));
}

/** Garante as colunas extras no fim da aba (não mexe nas colunas existentes). */
function ensureCols_(sh, h) {
  const miss = EXTRA.filter(k => h.names.indexOf(k) < 0);
  if (!miss.length) return h;
  sh.getRange(h.row, sh.getLastColumn() + 1, 1, miss.length).setValues([miss]);
  return header_(sh, 'ID');
}

/* ---------- Gravação ---------- */
const same_ = (a, b) => String(a == null ? '' : a).trim() === String(b == null ? '' : b).trim();

/** IDs de famílias excluídas pelo app: não são reaproveitados nem recriados por um celular desatualizado. */
function excluidos_() { try { return JSON.parse(PropertiesService.getScriptProperties().getProperty('excluidos') || '[]'); } catch (e) { return []; } }

function nextId_(ids) {
  let m = 0; ids.concat(excluidos_()).forEach(s => { const n = parseInt(String(s).replace(/\D/g, ''), 10); if (/^F\d+$/.test(s) && n > m) m = n; });
  return 'F' + String(m + 1).padStart(3, '0');
}

/**
 * items: [{ID, isNew, set:{coluna: valor}, base:{coluna: valor lido antes}}]
 * Para cada campo: se a planilha ainda tem o valor `base` (ou o mesmo valor novo), grava; senão é conflito e nada muda.
 * Famílias novas chegam com ID temporário "TMP-…" e recebem o próximo F### livre.
 */
function patch_(items, rotas, user) {
  const ss = SpreadsheetApp.getActive(), sh = ss.getSheetByName(CFG.CADASTRO);
  const h = ensureCols_(sh, header_(sh, 'ID')), lc = h.names.length, idCol = h.names.indexOf('ID') + 1;
  const nRows = Math.max(sh.getLastRow() - h.row, 1);
  const ids = sh.getRange(h.row + 1, idCol, nRows, 1).getValues().map(r => String(r[0]));
  const cache = CacheService.getScriptCache(), now = Utilities.formatDate(new Date(), tz_(), 'yyyy-MM-dd HH:mm:ss');
  const results = []; let wrote = false;

  items.forEach(it => {
    let id = String(it.ID || ''), tmp = null;
    if (/^TMP-/.test(id)) {
      tmp = id;
      const known = cache.get('tmp:' + tmp);       // reenvio após falha de rede: não duplica a família
      if (known && ids.indexOf(known) > -1) id = known;
      else { id = nextId_(ids); cache.put('tmp:' + tmp, id, 21600); }
    }
    let idx = ids.indexOf(id), r;
    // família que já existia e sumiu da planilha foi excluída: uma alteração atrasada não pode recriar a linha
    if (idx < 0 && !tmp && (!it.isNew || excluidos_().indexOf(id) > -1)) {
      results.push({ ID: id, row: { ID: id }, conflicts: {}, deleted: true }); return;
    }
    if (idx > -1) r = h.row + 1 + idx;
    else {
      const e = ids.indexOf('');
      if (e > -1) { r = h.row + 1 + e; ids[e] = id; } else { r = h.row + 1 + ids.length; ids.push(id); }
      sh.getRange(r, idCol).setValue(id); wrote = true;
    }
    const rng = sh.getRange(r, 1, 1, lc), cur = rng.getValues()[0], fml = rng.getFormulas()[0];
    const set = it.set || {}, base = it.base || {}, conflicts = {};
    let changed = false;
    Object.keys(set).forEach(k => {
      if (WRITABLE.indexOf(k) < 0) return;
      const c = h.names.indexOf(k); if (c < 0 || fml[c]) return;
      const now_ = cell_(cur[c]);
      let v = set[k]; if (v == null) v = '';
      if (same_(now_, v)) return;                                   // já está igual
      if (!tmp && k in base && !same_(now_, base[k])) { conflicts[k] = now_; return; } // alguém mudou antes
      if (/^Nascimento /.test(k) && v) { const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})$/); if (m) v = new Date(+m[1], +m[2] - 1, +m[3]); }
      if (/^Telefone/.test(k) && v !== '') sh.getRange(r, c + 1).setNumberFormat('@');
      sh.getRange(r, c + 1).setValue(v); changed = true;
    });
    if (changed) {
      const ca = h.names.indexOf('Atualizado em'), cp = h.names.indexOf('Atualizado por');
      if (ca > -1) sh.getRange(r, ca + 1).setValue(now);
      if (cp > -1) sh.getRange(r, cp + 1).setValue(user);
      wrote = true;
    }
    SpreadsheetApp.flush();
    const row = toObj_(h.names, sh.getRange(r, 1, 1, lc).getValues()[0]);
    const res = { ID: id, row: row, conflicts: conflicts }; if (tmp) res.tmpId = tmp;
    results.push(res);
  });

  if (rotas.length) {
    const rs = ss.getSheetByName(CFG.ROTAS), rh = header_(rs, 'Rota'), nr = rs.getLastRow() - rh.row;
    if (nr > 0) {
      const rr = rs.getRange(rh.row + 1, 1, nr, rh.names.length), vals = rr.getValues(), fm = rr.getFormulas();
      const cRota = rh.names.indexOf('Rota');
      rotas.forEach(o => {
        const i = vals.findIndex(v => +v[cRota] === +o.Rota); if (i < 0) return;
        ['Voluntário / carro', 'Telefone do voluntário'].forEach(k => {
          const c = rh.names.indexOf(k); if (c < 0 || fm[i][c] || !(k in o) || same_(vals[i][c], o[k])) return;
          if (/^Telefone/.test(k)) rs.getRange(rh.row + 1 + i, c + 1).setNumberFormat('@');
          rs.getRange(rh.row + 1 + i, c + 1).setValue(o[k]); wrote = true;
        });
      });
    }
  }
  return { ok: true, rev: wrote ? bump_() : rev_(), results: results };
}

/**
 * Apaga a linha da família. `nome` é o responsável que a pessoa viu na tela: se a planilha tiver outro, nada é apagado.
 * Repetir o pedido (ex.: a resposta se perdeu) não apaga mais nada. Recuperar: Arquivo > Histórico de versões.
 */
function excluir_(id, nome) {
  if (/^TMP-/.test(id)) id = CacheService.getScriptCache().get('tmp:' + id) || id;
  if (!id) return { ok: false, error: 'Família não informada' };
  const sh = SpreadsheetApp.getActive().getSheetByName(CFG.CADASTRO), h = header_(sh, 'ID'), n = sh.getLastRow() - h.row;
  const cId = h.names.indexOf('ID'), cNm = h.names.indexOf('Nome do responsável');
  const rows = n > 0 ? sh.getRange(h.row + 1, 1, n, h.names.length).getValues() : [];
  const i = rows.findIndex(r => String(r[cId]) === id);
  if (i < 0) return { ok: true, ID: id, rev: rev_() };
  if (!same_(rows[i][cNm], nome)) return { ok: false, error: 'O nome do responsável em ' + id + ' mudou na planilha. Feche, confira o cadastro e tente de novo.' };
  const ex = excluidos_(); ex.push(id);
  PropertiesService.getScriptProperties().setProperty('excluidos', JSON.stringify(ex.slice(-800)));
  sh.deleteRow(h.row + 1 + i);
  SpreadsheetApp.flush();
  return { ok: true, ID: id, rev: bump_() };
}

/* ---------- Modo voluntário: link por rota ---------- */
/** Chave da rota: HMAC-SHA256(SEGREDO, "rota:N") em base64url, 16 caracteres. */
function hmac_(s) { return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(s, CFG.SEGREDO)).slice(0, 16); }
function chave_(n) { return hmac_('rota:' + n); }
/** Chave de uma família só (entrega avulsa): HMAC-SHA256(SEGREDO, "fam:ID"). */
function chaveFam_(id) { return hmac_('fam:' + id); }
/** Compara todos os caracteres (sem parar no primeiro diferente). */
function eqCt_(a, b) {
  a = String(a); b = String(b);
  let d = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) d |= (a.charCodeAt(i) | 0) ^ b.charCodeAt(i);
  return d === 0;
}
/** Devolve o número da rota se `rota` é inteiro (1–999) e `k` é a chave dela; senão 0. */
function rotaOk_(rota, k) {
  const s = String(rota == null ? '' : rota).trim();
  if (!/^[1-9]\d{0,2}$/.test(s)) return 0;
  const n = +s;
  return eqCt_(k == null ? '' : k, chave_(n)) ? n : 0;
}
/** Devolve o ID se é um ID de família válido e `k` é a chave dele; senão ''. */
function famOk_(id, k) {
  id = String(id == null ? '' : id).trim();
  if (!/^[A-Za-z0-9_-]{1,20}$/.test(id)) return '';
  return eqCt_(k == null ? '' : k, chaveFam_(id)) ? id : '';
}
/**
 * Chaves das rotas 1–40 (e de qualquer rota maior usada no cadastro) e de cada família,
 * para o app da equipe montar os links.
 */
function chaves_() {
  if (!CFG.SEGREDO || CFG.SEGREDO === CFG.TOKEN) throw new Error('Defina o SEGREDO no Code.gs (diferente do TOKEN)');
  let max = 40; const fams = {};
  readCadastro_().forEach(f => {
    const n = +f['Rota 2026']; if (n > max && n <= 999 && n === Math.floor(n)) max = n;
    const id = String(f.ID); if (/^[A-Za-z0-9_-]{1,20}$/.test(id)) fams[id] = chaveFam_(id);
  });
  const o = {}; for (let n = 1; n <= max; n++) o[n] = chave_(n);
  return { chaves: o, familias: fams };
}

/** Igual ao partOf do app (e à fórmula da planilha). */
function partOf_(s) { s = String(s == null ? '' : s).trim(); return (s === 'Saiu' || s === 'Não frequenta') ? 'Não' : (!s || s === 'A confirmar') ? 'A confirmar' : 'Sim'; }
function naRota_(f, n) { return String(f['Rota 2026'] == null ? '' : f['Rota 2026']).trim() !== '' && +f['Rota 2026'] === n && partOf_(f['Status 2026']) !== 'Não'; }
/** O link alcança a família? n = número da rota, ou o ID da família no link avulso. */
function noAlvo_(f, n) { return typeof n === 'number' ? naRota_(f, n) : String(f.ID) === n && partOf_(f['Status 2026']) !== 'Não'; }
function nasc_(v) {
  const s = String(v == null ? '' : v).trim(); let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return m[1] + '-' + m[2] + '-' + m[3];
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return m ? m[3] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[1]).slice(-2) : '';
}
function ageOn_(b, ref) { const x = b.split('-').map(Number), y = ref.split('-').map(Number); let a = y[0] - x[0]; if (y[1] < x[1] || (y[1] === x[1] && y[2] < x[2])) a--; return a; }
function faixa_(a) { return a <= 2 ? '0-2' : a <= 5 ? '3-5' : a <= 9 ? '6-9' : a <= 12 ? '10-12' : '13-17'; }

// Únicos campos do cadastro que o voluntário recebe (sem datas de nascimento nem dados de outras rotas)
const VOL_COLS = ['ID', 'Nome do responsável', 'Telefone (WhatsApp, 11 dígitos)', 'Setor', 'Rua', 'Quadra', 'Lote',
  'Complemento / referência', 'Latitude', 'Longitude', 'Link de localização informado', 'Ordem na rota', 'Observações',
  'Entregue 2026', 'Motivo da não entrega', 'Entregue em', 'Baixa por'];
/** Família reduzida para o voluntário: crianças/jovens até 17 anos só com primeiro nome, sexo e faixa. */
function slim_(f) {
  const o = {};
  VOL_COLS.forEach(k => { const v = f[k]; o[k] = v == null ? '' : v; });
  const kids = [];
  for (let i = 1; i <= 9; i++) {
    const nome = String(f['Nome ' + i] == null ? '' : f['Nome ' + i]).trim(), b = nasc_(f['Nascimento ' + i]);
    const sx = String(f['Sexo ' + i] == null ? '' : f['Sexo ' + i]).trim().toUpperCase().charAt(0);
    if (!nome && !b && !sx) continue;
    const a = b ? ageOn_(b, CFG.REF) : null;
    if (a !== null && a > 17) continue;                       // adulto não recebe kit
    kids.push({ nome: nome.split(/\s+/)[0], sexo: sx === 'F' || sx === 'M' ? sx : '', faixa: a === null || a < 0 ? '' : faixa_(a) });
  }
  o.criancas = kids;
  return o;
}
function rota_(n) {
  const fams = readCadastro_().filter(f => naRota_(f, n)).map(slim_)
    .sort((a, b) => ((+a['Ordem na rota'] || 999) - (+b['Ordem na rota'] || 999)) || String(a.ID).localeCompare(String(b.ID)));
  let vol = '';
  try { const r = readRotas_().find(o => +o.Rota === n); if (r) vol = String(r['Voluntário / carro'] || '').trim(); } catch (e) {}
  return { rota: n, voluntario: vol, familias: fams, infortunios: readInf_(n).map(slimInf_), rev: rev_() };
}
/** Entrega avulsa: só a família do link (vazia se ela saiu da lista de entregas). */
function fam_(id) {
  return { fam: id, voluntario: '', familias: readCadastro_().filter(f => noAlvo_(f, id)).map(slim_), infortunios: [], rev: rev_() };
}

/**
 * items: [{ID, st: 'entregue'|'problema'|'aberto', motivo, em: 'yyyy-MM-dd HH:mm:ss' (hora da baixa no celular), por}]
 * Grava só as colunas da entrega e da auditoria, e só de famílias que o link alcança agora (a rota, ou a família avulsa).
 */
function baixa_(n, items, user, inf, infDel) {
  const sh = SpreadsheetApp.getActive().getSheetByName(CFG.CADASTRO);
  const h = ensureCols_(sh, header_(sh, 'ID')), lc = h.names.length, idCol = h.names.indexOf('ID');
  const nRows = sh.getLastRow() - h.row, data = nRows > 0 ? sh.getRange(h.row + 1, 1, nRows, lc).getValues() : [];
  const now = Utilities.formatDate(new Date(), tz_(), 'yyyy-MM-dd HH:mm:ss'), results = [];
  let wrote = false;
  items.slice(0, 200).forEach(it => {
    const id = String(it && it.ID || ''), st = it && it.st;
    const i = id ? data.findIndex(r => String(r[idCol]) === id) : -1;
    if (i < 0) { results.push({ ID: id, ok: false, error: 'Família não encontrada' }); return; }
    if (!noAlvo_(toObj_(h.names, data[i]), n)) { results.push({ ID: id, ok: false, error: typeof n === 'number' ? 'Família fora desta rota' : 'Família fora da lista de entregas' }); return; }
    if (['entregue', 'problema', 'aberto'].indexOf(st) < 0) { results.push({ ID: id, ok: false, error: 'Situação inválida' }); return; }
    const por = String(it.por || user || '').trim().slice(0, 60);
    let em = String(it.em || '');
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(em) || em > now) em = now;
    const set = {
      'Entregue 2026': st === 'entregue' ? 'Sim' : 'Não',
      'Motivo da não entrega': st === 'problema' ? txt_(String(it.motivo || '').trim().slice(0, 200) || 'Outro') : '',
      'Entregue em': st === 'entregue' ? em : '',
      'Baixa por': st === 'aberto' ? '' : txt_(por)
    };
    const r = h.row + 1 + i, fml = sh.getRange(r, 1, 1, lc).getFormulas()[0];
    let changed = false;
    Object.keys(set).forEach(k => {
      const c = h.names.indexOf(k); if (c < 0 || fml[c] || same_(cell_(data[i][c]), set[k])) return;
      sh.getRange(r, c + 1).setValue(set[k]); changed = true;
    });
    if (changed) {
      const ca = h.names.indexOf('Atualizado em'), cp = h.names.indexOf('Atualizado por');
      if (ca > -1) sh.getRange(r, ca + 1).setValue(now);
      if (cp > -1) sh.getRange(r, cp + 1).setValue(txt_(por));
      wrote = true;
    }
    SpreadsheetApp.flush();
    results.push({ ID: id, ok: true, row: slim_(toObj_(h.names, sh.getRange(r, 1, 1, lc).getValues()[0])) });
  });
  // infortúnios ocultos são registrados só pelo link da rota
  if (typeof n === 'number' && ((inf || []).length || (infDel || []).length)) { if (infortunios_(n, inf || [], infDel || [], user, now)) wrote = true; }
  return { ok: true, rev: wrote ? bump_() : rev_(), results: results, infortunios: typeof n === 'number' ? readInf_(n).map(slimInf_) : [] };
}

/** Texto vindo do link do voluntário nunca vira fórmula na planilha. */
function txt_(s) { s = String(s == null ? '' : s); return /^[=+\-@]/.test(s) ? "'" + s : s; }

/* ---------- Infortúnio oculto: cesta doada na hora a alguém sem cadastro ---------- */
// Nenhum campo é obrigatório: a descrição pode ficar vazia. O ID é criado no celular (INF-…) e evita duplicar no reenvio.
const INF_HEAD = ['ID', 'Rota', 'Registrado em', 'Registrado por', 'Descrição'];
function infSheet_(create) {
  const ss = SpreadsheetApp.getActive(); let sh = ss.getSheetByName(CFG.INFORT);
  if (sh || !create) return sh;
  sh = ss.insertSheet(CFG.INFORT, ss.getNumSheets());          // no fim: "Mapa 2026" continua a primeira aba
  sh.getRange(1, 1, 1, INF_HEAD.length).setValues([INF_HEAD]); sh.setFrozenRows(1);
  return sh;
}
/** Infortúnios da rota n (ou de todas, com n = 0). */
function readInf_(n) {
  const sh = infSheet_(false); if (!sh || sh.getLastRow() < 2) return [];
  const h = header_(sh, 'ID'), k = sh.getLastRow() - h.row; if (k < 1) return [];
  return sh.getRange(h.row + 1, 1, k, h.names.length).getValues().map(r => toObj_(h.names, r))
    .filter(o => String(o.ID || '') !== '' && (!n || +o.Rota === n))
    .sort((a, b) => String(a['Registrado em']).localeCompare(String(b['Registrado em'])));
}
function slimInf_(o) { const r = {}; ['ID', 'Registrado em', 'Registrado por', 'Descrição'].forEach(k => r[k] = o[k] == null ? '' : o[k]); return r; }
/** Inclui (add: [{ID, texto, em, por}]) e remove (del: [ID]) infortúnios, só da rota n. Devolve true se gravou. */
function infortunios_(n, add, del, user, now) {
  const sh = infSheet_(true), h = header_(sh, 'ID'), lc = h.names.length, c = k => h.names.indexOf(k);
  const ids = () => { const k = sh.getLastRow() - h.row; return k > 0 ? sh.getRange(h.row + 1, 1, k, lc).getValues() : []; };
  let rows = ids(), wrote = false;
  add.slice(0, 50).forEach(o => {
    const id = String(o && o.ID || '');
    if (!/^INF-[\w-]{4,40}$/.test(id) || rows.some(r => String(r[c('ID')]) === id)) return;   // inválido ou já gravado
    let em = String(o.em || ''); if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(em) || em > now) em = now;
    const row = h.names.map(() => '');
    row[c('ID')] = id; row[c('Rota')] = n; row[c('Registrado em')] = em;
    row[c('Registrado por')] = txt_(String(o.por || user || '').trim().slice(0, 60));
    row[c('Descrição')] = txt_(String(o.texto || '').trim().slice(0, 500));
    sh.getRange(h.row + 1 + rows.length, 1, 1, lc).setValues([row]); rows.push(row); wrote = true;
  });
  // remove de baixo para cima; só apaga infortúnio desta rota
  for (let i = rows.length - 1; i >= 0; i--) {
    if (del.indexOf(String(rows[i][c('ID')])) > -1 && +rows[i][c('Rota')] === n) { sh.deleteRow(h.row + 1 + i); wrote = true; }
  }
  SpreadsheetApp.flush();
  return wrote;
}

/* ---------- Links curtos do Google Maps ---------- */
// Só segue endereços do Google Maps (cada redirecionamento é conferido de novo)
const HOSTS = /^(maps\.app\.goo\.gl|goo\.gl|consent\.google\.com|(www\.|maps\.)?google\.com(\.br)?)$/i;
function hostOk_(u) { const m = String(u).match(/^https?:\/\/([^\/?#:]+)/i); return !!m && HOSTS.test(m[1]); }

/**
 * Lê a localização de um link de mapa ou de coordenadas: {lat, lon, tipo} ou null.
 * Só devolve ponto exato. O "@lat,lon" do link é o centro da TELA de quem copiou (costuma ficar 200 a 700 m
 * longe da casa), por isso nunca é usado como pino. Regra igual no index.html (parseLoc) e no Code.gs (coords_).
 */
function coords_(t) {
  t = String(t == null ? '' : t).trim(); if (!t) return null;
  for (let i = 0; i < 2 && /%[0-9a-f]{2}/i.test(t); i++) { try { t = decodeURIComponent(t); } catch (e) { break; } }
  const N = '([-+]?\\d{1,3}\\.\\d+)', P = N + '\\s*,[\\s+]*' + N, rx = (a, f) => new RegExp(a, f);
  const ok = (a, b, tipo) => { a = +a; b = +b; return Math.abs(a) <= 90 && Math.abs(b) <= 180 && (a || b) ? { lat: a, lon: b, tipo: tipo } : null; };
  const url = /^https?:\/\//i.test(t); let m;
  if (url) {
    // Street View: vale o local da foto (o pino, quando há, é só a busca feita antes)
    if (/!1e1(?!\d)/.test(t) && (m = t.match(rx('/@' + N + ',' + N + ',[\\d.]+a,')))) return ok(m[1], m[2], 'rua');
    if (/map_action=pano/i.test(t) && (m = t.match(rx('[?&]viewpoint=' + P, 'i')))) return ok(m[1], m[2], 'rua');
    // Trajeto: vale o destino, nunca a origem
    if ((m = t.match(rx('[?&](?:destination|daddr)=(?:loc:)?[\\s+]*' + P, 'i')))) return ok(m[1], m[2], 'pino');
    if ((m = t.match(/\/dir\/([^?]*)/i))) {
      const seg = m[1].split(/\/@|\/data=/)[0].split('/').filter(x => x.trim());
      const c = (seg[seg.length - 1] || '').match(rx('^[\\s+]*' + P + '[\\s+]*$')); if (c) return ok(c[1], c[2], 'pino');
      const e = m[1].match(rx('!1d' + N + '!2d' + N + '(?:!3e\\d)?(?:!5i\\d)?/?$')); return e ? ok(e[2], e[1], 'pino') : null;
    }
    // Pino do local
    const pins = t.match(rx('!3d' + N + '!4d' + N, 'g'));
    if (pins) { m = pins[pins.length - 1].match(rx('!3d' + N + '!4d' + N)); return ok(m[1], m[2], 'pino'); }
    if ((m = t.match(rx('[?&](?:q|query)=(?:loc:)?[\\s+]*' + P, 'i')))) return ok(m[1], m[2], 'pino');
    if ((m = t.match(rx('/(?:search|place)/[\\s+]*' + P, 'i')))) return ok(m[1], m[2], 'pino');
    // "ll" é o pino em outros mapas (Apple, Waze); no Google é só o centro da tela
    if (!/^https?:\/\/[^\/?#]*(google\.|goo\.gl)/i.test(t) && (m = t.match(rx('[?&](?:ll|coordinate)=' + P, 'i')))) return ok(m[1], m[2], 'pino');
  }
  // Graus, minutos e segundos: 16°49'36.2"S 49°18'26.6"W
  const G = '(\\d{1,3})°\\s*(\\d{1,2})[\'’′]\\s*(\\d{1,2}(?:[.,]\\d+)?)(?:"|”|″|\'\')\\s*';
  if ((m = t.match(rx((url ? '/' : '^') + G + '([NS])[\\s,+]+' + G + '([EWLO])', 'i')))) {
    const g = i => (+m[i] + m[i + 1] / 60 + String(m[i + 2]).replace(',', '.') / 3600) * (/[SWO]/i.test(m[i + 3]) ? -1 : 1);
    return ok(g(1).toFixed(7), g(5).toFixed(7), 'pino');
  }
  if (url) return null;
  if ((m = t.match(rx('^\\(?\\s*' + N + '(?:\\s*[,;]\\s*|\\s+)' + N + '\\s*\\)?$')))) return ok(m[1], m[2], 'texto');
  m = t.match(/^(-?\d{1,2}),(\d{3,})\s*[,;\s]\s*(-?\d{1,3}),(\d{3,})$/);
  return m ? ok(m[1] + '.' + m[2], m[3] + '.' + m[4], 'texto') : null;
}
function expand_(url) {
  let u = String(url || '').trim();
  for (let i = 0; i < 6; i++) {
    if (!hostOk_(u)) return { error: 'URL não permitida' };
    const c0 = coords_(u); if (c0) return Object.assign({ url: u }, c0);
    const r = UrlFetchApp.fetch(u, { followRedirects: false, muteHttpExceptions: true }), code = r.getResponseCode(), hd = r.getHeaders();
    const loc = hd['Location'] || hd['location'];
    if (code >= 300 && code < 400 && loc) { u = loc; continue; }
    // Não procura números no conteúdo da página: eles indicam a região de quem consulta, não a casa.
    return { url: u, error: 'O link não traz o ponto exato' };
  }
  return { url: u, error: 'Muitos redirecionamentos' };
}
