import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

const E = process.env;
if (!E.ADMIN_EMAIL || !E.ADMIN_PASSWORD) throw new Error('ADMIN_EMAIL et ADMIN_PASSWORD sont obligatoires');
const SECRET = E.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const DB = E.DB_PATH || './data/app.db';
fs.mkdirSync(path.dirname(DB), { recursive: true });
const db = new DatabaseSync(DB);
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY,nom TEXT,email TEXT UNIQUE,hash TEXT,role TEXT,actif INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS clients(id INTEGER PRIMARY KEY,nom TEXT,tel TEXT,adresse TEXT,agent_id INTEGER REFERENCES users(id));
CREATE TABLE IF NOT EXISTS ventes(id INTEGER PRIMARY KEY AUTOINCREMENT,client_id INTEGER REFERENCES clients(id),agent_id INTEGER REFERENCES users(id),date TEXT,lignes TEXT,total INTEGER);
CREATE TABLE IF NOT EXISTS paiements(id INTEGER PRIMARY KEY,vente_id INTEGER REFERENCES ventes(id) ON DELETE CASCADE,date TEXT,montant INTEGER,mode TEXT);`);
const all = (q, ...p) => db.prepare(q).all(...p);
const get = (q, ...p) => db.prepare(q).get(...p);
const run = (q, ...p) => db.prepare(q).run(...p);

const hash = (mdp, sel = crypto.randomBytes(16).toString('hex')) => sel + ':' + crypto.scryptSync(mdp, sel, 32).toString('hex');
const egal = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const sign = s => crypto.createHmac('sha256', SECRET).update(s).digest('hex');
function seed(nom, email, mdp, role) {
  const u = get('SELECT id FROM users WHERE email=?', email.toLowerCase());
  if (!u) run('INSERT INTO users(nom,email,hash,role) VALUES(?,?,?,?)', nom, email.toLowerCase(), hash(mdp), role);
  else if (role === 'admin') run("UPDATE users SET hash=?,role='admin',actif=1 WHERE id=?", hash(mdp), u.id);
}
seed('Administrateur', E.ADMIN_EMAIL, E.ADMIN_PASSWORD, 'admin');
if (E.USER_EMAIL && E.USER_PASSWORD) seed(E.USER_NAME || 'Agent', E.USER_EMAIL, E.USER_PASSWORD, 'agent');

class Err extends Error { constructor(m, c = 400) { super(m); this.code = c; } }
const txt = (v, n, req) => { v = String(v ?? '').trim().slice(0, 200); if (req && !v) throw new Err(n + ' obligatoire'); return v; };
const cents = v => { const n = Math.round(Number(v) * 100); if (!Number.isSafeInteger(n) || n < 0) throw new Err('Montant invalide'); return n; };
const jour = v => { v = v || new Date().toLocaleDateString('fr-CA', { timeZone: E.TZ || 'Africa/Algiers' }); if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Err('Date invalide (AAAA-MM-JJ)'); return v; };
const admin = u => { if (u.role !== 'admin') throw new Err('Réservé à l’administrateur', 403); };

function notifier(evenement, donnees) {
  if (!E.N8N_WEBHOOK_URL) return;
  fetch(E.N8N_WEBHOOK_URL, { method: 'POST', headers: { 'content-type': 'application/json', 'x-webhook-secret': E.N8N_WEBHOOK_SECRET || '' }, body: JSON.stringify({ evenement, donnees }), signal: AbortSignal.timeout(5000) })
    .catch(e => console.error('Webhook n8n :', e.message));
}

function donnees(u) {
  const w = u.role === 'agent' ? ' WHERE agent_id=' + Number(u.id) : '';
  const clients = all('SELECT * FROM clients' + w + ' ORDER BY nom');
  const pays = all('SELECT * FROM paiements ORDER BY date,id');
  const ventes = all('SELECT * FROM ventes' + w + ' ORDER BY date DESC,id DESC').map(v => {
    const paiements = pays.filter(p => p.vente_id === v.id).map(p => ({ ...p, montant: p.montant / 100 }));
    const paye = pays.filter(p => p.vente_id === v.id).reduce((s, p) => s + p.montant, 0);
    return { ...v, numero: `FAC-${v.date.slice(0, 4)}-${String(v.id).padStart(4, '0')}`, lignes: JSON.parse(v.lignes), total: v.total / 100, paye: paye / 100, reste: (v.total - paye) / 100, paiements };
  });
  const agents = all('SELECT id,nom,email,role,actif FROM users' + (u.role === 'agent' ? ' WHERE id=' + Number(u.id) : ''));
  return { moi: { id: u.id, nom: u.nom, role: u.role }, devise: E.DEVISE || 'DA', societe: E.SOCIETE || 'Ma Société', clients, ventes, agents };
}
const somme = (l, k) => Math.round(l.reduce((s, x) => s + x[k] * 100, 0)) / 100;
function stats(d) {
  const mois = {};
  const m = k => mois[k] ||= { mois: k, ca: 0, encaisse: 0 };
  for (const v of d.ventes) { m(v.date.slice(0, 7)).ca += v.total; for (const p of v.paiements) m(p.date.slice(0, 7)).encaisse += p.montant; }
  const agents = d.agents.map(a => { const l = d.ventes.filter(v => v.agent_id === a.id); return { agent: a.nom, ventes: l.length, ca: somme(l, 'total'), encaisse: somme(l, 'paye'), dette: somme(l, 'reste') }; }).filter(a => a.ventes);
  return { ca: somme(d.ventes, 'total'), encaisse: somme(d.ventes, 'paye'), dette: somme(d.ventes, 'reste'), mois: Object.values(mois).sort((a, b) => a.mois.localeCompare(b.mois)), agents };
}
const dettes = d => d.clients.map(c => ({ client_id: c.id, client: c.nom, tel: c.tel, dette: somme(d.ventes.filter(v => v.client_id === c.id), 'reste') })).filter(x => x.dette > 0).sort((a, b) => b.dette - a.dette);

function xlsx(feuilles) {
  const x = s => String(s ?? '').replace(/[\x00-\x08\x0b-\x1f]/g, '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const ns = 'http://schemas.openxmlformats.org/', ct = 'application/vnd.openxmlformats-officedocument.spreadsheetml.';
  const f = {
    '[Content_Types].xml': `<Types xmlns="${ns}package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${ct}sheet.main+xml"/>${feuilles.map((_, i) => `<Override PartName="/xl/worksheets/s${i}.xml" ContentType="${ct}worksheet+xml"/>`).join('')}</Types>`,
    '_rels/.rels': `<Relationships xmlns="${ns}package/2006/relationships"><Relationship Id="r1" Type="${ns}officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<workbook xmlns="${ns}spreadsheetml/2006/main" xmlns:r="${ns}officeDocument/2006/relationships"><sheets>${feuilles.map((s, i) => `<sheet name="${s[0]}" sheetId="${i + 1}" r:id="r${i}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${ns}package/2006/relationships">${feuilles.map((_, i) => `<Relationship Id="r${i}" Type="${ns}officeDocument/2006/relationships/worksheet" Target="worksheets/s${i}.xml"/>`).join('')}</Relationships>`
  };
  feuilles.forEach(([, rows], i) => f[`xl/worksheets/s${i}.xml`] = `<worksheet xmlns="${ns}spreadsheetml/2006/main"><sheetData>${rows.map(r => `<row>${r.map(c => typeof c === 'number' ? `<c><v>${c}</v></c>` : `<c t="inlineStr"><is><t>${x(c)}</t></is></c>`).join('')}</row>`).join('')}</sheetData></worksheet>`);
  const loc = [], cen = []; let off = 0;
  for (const [nom, contenu] of Object.entries(f)) {
    const d = Buffer.from(contenu), n = Buffer.from(nom), h = Buffer.alloc(30), c = Buffer.alloc(46);
    const crc = zlib.crc32(d);
    h.writeUInt32LE(0x04034b50); h.writeUInt16LE(20, 4); h.writeUInt32LE(crc, 14); h.writeUInt32LE(d.length, 18); h.writeUInt32LE(d.length, 22); h.writeUInt16LE(n.length, 26);
    c.writeUInt32LE(0x02014b50); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt32LE(crc, 16); c.writeUInt32LE(d.length, 20); c.writeUInt32LE(d.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42);
    loc.push(h, n, d); cen.push(c, n); off += 30 + n.length + d.length;
  }
  const fin = Buffer.alloc(22), dir = Buffer.concat(cen), nb = cen.length / 2;
  fin.writeUInt32LE(0x06054b50); fin.writeUInt16LE(nb, 8); fin.writeUInt16LE(nb, 10); fin.writeUInt32LE(dir.length, 12); fin.writeUInt32LE(off, 16);
  return Buffer.concat([...loc, dir, fin]);
}

function visible(u, table, id) {
  const r = get(`SELECT * FROM ${table} WHERE id=?`, Number(id));
  if (!r || (u.role === 'agent' && r.agent_id !== u.id)) throw new Err('Introuvable', 404);
  return r;
}
function payer(u, b) {
  const v = visible(u, 'ventes', b.vente_id), m = cents(b.montant);
  const reste = v.total - get('SELECT COALESCE(SUM(montant),0) s FROM paiements WHERE vente_id=?', v.id).s;
  if (!m || m > reste) throw new Err(`Montant à saisir entre 0 et ${reste / 100}`);
  run('INSERT INTO paiements(vente_id,date,montant,mode) VALUES(?,?,?,?)', v.id, jour(b.date), m, txt(b.mode) || 'Espèces');
  notifier('paiement.enregistre', { vente_id: v.id, montant: m / 100, reste: (reste - m) / 100 });
}

const routes = {
  'POST clients': (u, b, id) => {
    const agent = u.role === 'agent' ? u.id : Number(b.agent_id) || u.id || null;
    const r = run('INSERT INTO clients(nom,tel,adresse,agent_id) VALUES(?,?,?,?)', txt(b.nom, 'Nom', 1), txt(b.tel), txt(b.adresse), agent);
    notifier('client.cree', { id: Number(r.lastInsertRowid), nom: b.nom });
    return { id: Number(r.lastInsertRowid) };
  },
  'PUT clients': (u, b, id) => {
    const c = visible(u, 'clients', id);
    run('UPDATE clients SET nom=?,tel=?,adresse=?,agent_id=? WHERE id=?', txt(b.nom, 'Nom', 1), txt(b.tel), txt(b.adresse), u.role === 'agent' ? u.id : Number(b.agent_id) || c.agent_id, c.id);
  },
  'POST ventes': (u, b) => {
    const c = visible(u, 'clients', b.client_id);
    if (!Array.isArray(b.lignes) || !b.lignes.length) throw new Err('Ajoutez au moins une ligne');
    let total = 0;
    const lignes = b.lignes.map(l => { const q = Number(l.q), p = cents(l.p); if (!(q > 0)) throw new Err('Quantité invalide'); total += Math.round(q * p); return { d: txt(l.d, 'Désignation', 1), q, p: p / 100 }; });
    const paye = cents(b.paye || 0);
    if (!total || paye > total) throw new Err('Total ou montant payé invalide');
    const agent = u.role === 'agent' ? u.id : c.agent_id;
    const id = Number(run('INSERT INTO ventes(client_id,agent_id,date,lignes,total) VALUES(?,?,?,?,?)', c.id, agent, jour(b.date), JSON.stringify(lignes), total).lastInsertRowid);
    notifier('vente.creee', { id, client: c.nom, total: total / 100 });
    if (paye) payer(u, { vente_id: id, montant: paye / 100, date: b.date, mode: b.mode });
    return { id };
  },
  'POST paiements': payer,
  'DELETE ventes': (u, b, id) => { admin(u); run('DELETE FROM ventes WHERE id=?', Number(id)); },
  'DELETE paiements': (u, b, id) => { admin(u); run('DELETE FROM paiements WHERE id=?', Number(id)); },
  'POST agents': (u, b) => {
    admin(u);
    if (String(b.motdepasse || '').length < 8) throw new Err('Mot de passe : 8 caractères minimum');
    const email = txt(b.email, 'E-mail', 1).toLowerCase();
    if (get('SELECT 1 FROM users WHERE email=?', email)) throw new Err('E-mail déjà utilisé');
    run('INSERT INTO users(nom,email,hash,role) VALUES(?,?,?,?)', txt(b.nom, 'Nom', 1), email, hash(b.motdepasse), b.role === 'admin' ? 'admin' : 'agent');
  },
  'PUT agents': (u, b, id) => { admin(u); if (Number(id) === u.id) throw new Err('Impossible de désactiver votre compte'); run('UPDATE users SET actif=? WHERE id=?', b.actif ? 1 : 0, Number(id)); }
};

function session(req) {
  const cle = req.headers['x-api-key'] || (req.headers.authorization || '').replace(/^Bearer /, '');
  if (cle && E.API_KEY && egal(cle, E.API_KEY)) return { id: 0, nom: 'API', role: 'admin' };
  const [id, exp, sig] = (/(?:^|; )s=([^;]+)/.exec(req.headers.cookie || '')?.[1] || '').split('.');
  if (!sig || !egal(sig, sign(id + '.' + exp)) || exp < Date.now()) return null;
  return get('SELECT * FROM users WHERE id=? AND actif=1', Number(id));
}
const op = (summary, extra = {}) => ({ operationId: summary.replace(/\W/g, '_'), summary, responses: { 200: { description: 'OK' } }, ...extra });
const schemaPaiement = {
  type: 'object', required: ['vente_id', 'montant'],
  properties: { vente_id: { type: 'integer' }, montant: { type: 'number' }, date: { type: 'string' }, mode: { type: 'string' } }
};
const openapi = () => ({
  openapi: '3.1.0', info: { title: 'Gestion commerciale', version: '1.0.0' },
  servers: [{ url: E.PUBLIC_URL || 'http://gestion:3000' }],
  components: { securitySchemes: { cle: { type: 'apiKey', in: 'header', name: 'X-API-Key' } } }, security: [{ cle: [] }],
  paths: {
    '/api/stats': { get: op('statistiques') }, '/api/dettes': { get: op('dettes_clients') },
    '/api/data': { get: op('toutes_les_donnees') },
    '/api/paiements': { post: op('enregistrer_paiement', { requestBody: { required: true, content: { 'application/json': { schema: schemaPaiement } } } }) }
  }
});

const essais = new Map();
http.createServer(async (req, res) => {
  const envoyer = (code, corps, type = 'application/json', h = {}) => { res.writeHead(code, { 'content-type': type, 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', ...h }); res.end(type === 'application/json' ? JSON.stringify(corps) : corps); };
  try {
    const url = new URL(req.url, 'http://x'), p = url.pathname;
    if (p === '/') return envoyer(200, fs.readFileSync(new URL('./index.html', import.meta.url)), 'text/html; charset=utf-8');
    if (p === '/health') return envoyer(200, { ok: true });
    if (p === '/openapi.json') return envoyer(200, openapi());
    let b = {};
    if (req.method === 'POST' || req.method === 'PUT') {
      if (!req.headers['content-type']?.startsWith('application/json')) throw new Err('JSON requis', 415);
      let s = ''; for await (const c of req) { s += c; if (s.length > 1e5) throw new Err('Requête trop grande', 413); }
      try { b = JSON.parse(s || '{}') || {}; } catch { throw new Err('JSON invalide'); }
    }
    const secure = E.COOKIE_SECURE === 'true' ? '; Secure' : '';
    if (p === '/api/login') {
      const email = String(b.email || '').toLowerCase(), t = essais.get(email) || { n: 0, fin: 0 };
      if (t.n >= 5 && t.fin > Date.now()) throw new Err('Trop d’essais, patientez 10 minutes', 429);
      const u = get('SELECT * FROM users WHERE email=? AND actif=1', email);
      if (!u || !egal(hash(String(b.motdepasse || ''), u.hash.split(':')[0]), u.hash)) { essais.set(email, { n: t.fin > Date.now() ? t.n + 1 : 1, fin: Date.now() + 6e5 }); throw new Err('E-mail ou mot de passe incorrect', 401); }
      essais.delete(email);
      const jeton = u.id + '.' + (Date.now() + 43200000);
      return envoyer(200, { ok: true }, undefined, { 'set-cookie': `s=${jeton}.${sign(jeton)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${secure}` });
    }
    if (p === '/api/logout') return envoyer(200, {}, undefined, { 'set-cookie': 's=; Path=/; Max-Age=0' });
    const u = session(req);
    if (!u) throw new Err('Connexion requise', 401);
    const [, , res_, id] = p.split('/');
    if (req.method === 'GET') {
      const d = donnees(u);
      if (res_ === 'data') return envoyer(200, d);
      if (res_ === 'stats') return envoyer(200, stats(d));
      if (res_ === 'dettes') return envoyer(200, dettes(d));
      if (res_ === 'export.xlsx') {
        const nom = (l, i) => l.find(x => x.id === i)?.nom || '', m = url.searchParams.get('mois') || '';
        const s = stats(d);
        const fichier = xlsx([
          ['Ventes', [['Facture', 'Date', 'Client', 'Agent', 'Total', 'Payé', 'Reste'], ...d.ventes.filter(v => v.date.startsWith(m)).map(v => [v.numero, v.date, nom(d.clients, v.client_id), nom(d.agents, v.agent_id), v.total, v.paye, v.reste])]],
          ['Paiements', [['Facture', 'Date', 'Mode', 'Montant'], ...d.ventes.flatMap(v => v.paiements.filter(x => x.date.startsWith(m)).map(x => [v.numero, x.date, x.mode, x.montant]))]],
          ['Dettes', [['Client', 'Téléphone', 'Dette'], ...dettes(d).map(x => [x.client, x.tel, x.dette])]],
          ['Mois', [['Mois', 'Chiffre d’affaires', 'Encaissements'], ...s.mois.map(x => [x.mois, x.ca, x.encaisse])]],
          ['Agents', [['Agent', 'Ventes', 'CA', 'Encaissé', 'Dette'], ...s.agents.map(a => [a.agent, a.ventes, a.ca, a.encaisse, a.dette])]]
        ]);
        return envoyer(200, fichier, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', { 'content-disposition': 'attachment; filename="rapport.xlsx"' });
      }
    }
    const route = routes[req.method + ' ' + res_];
    if (!route) throw new Err('Introuvable', 404);
    envoyer(200, route(u, b, id) || { ok: true });
  } catch (e) {
    if (!(e instanceof Err)) console.error(e);
    envoyer(e instanceof Err ? e.code : 500, { erreur: e instanceof Err ? e.message : 'Erreur serveur' });
  }
}).listen(E.PORT || 3000, () => console.log('Application démarrée'));
