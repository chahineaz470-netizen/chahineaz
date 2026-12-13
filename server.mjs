#!/usr/bin/env node
/* ============================================================================
 *  GestiPro — serveur API + interface (server.mjs)
 *  Gestion des clients, ventes, factures, paiements et dettes.
 *  100 % Node.js sans dépendance externe (aucun npm install nécessaire).
 *
 *  Fonctions :
 *   - Authentification par jeton signé (HMAC), rôles admin / user
 *   - CRUD clients, agents, ventes, paiements, utilisateurs
 *   - Calcul automatique des dettes (vente, client, agent)
 *   - Statistiques : CA & encaissements par mois, performance par agent,
 *     vieillessement des dettes, KPI dashboard
 *   - Webhooks n8n sortants (événements) et entrant (/api/hooks/n8n)
 *   - Assistant IA : proxy compatible OpenAI ou agent n8n (AI_MODE)
 *   - Interface web servie depuis index.html
 * ==========================================================================*/

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/* ---------------------------------------------------------------------------
 * 0. Chargement automatique du fichier .env (sans dépendance)
 *    - les variables déjà définies dans l'environnement (Docker, systemd...)
 *      restent prioritaires ; le .env ne fait que compléter.
 * ------------------------------------------------------------------------ */
const __dirname = path.dirname(fileURLToPath(import.meta.url));

try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const eq = t.indexOf('=');
      if (eq <= 0) continue;
      const key = t.slice(0, eq).trim();
      let val = t.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
      if (!(key in process.env)) process.env[key] = val;
    }
  }
} catch { /* .env illisible : on continue avec les variables d'environnement */ }

/* ---------------------------------------------------------------------------
 * 1. Configuration (variables d'environnement)
 * ------------------------------------------------------------------------ */
const CFG = {
  version: '1.0.0',
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '0.0.0.0',
  appName: process.env.APP_NAME || 'GestiPro',
  currency: (process.env.APP_CURRENCY || 'EUR').toUpperCase(),
  corsOrigin: process.env.CORS_ORIGIN || '*',
  secret: process.env.APP_SECRET || '',
  adminUsername: process.env.ADMIN_USERNAME || 'admin',
  adminPassword: process.env.ADMIN_PASSWORD || 'admin123',
  adminName: process.env.ADMIN_NAME || 'Administrateur',
  sessionHours: Number(process.env.SESSION_HOURS || 12),
  dataDir: path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data')),
  seedDemo: String(process.env.SEED_DEMO || '').toLowerCase() === 'true',
  // n8n sortant
  n8nWebhookUrl: process.env.N8N_WEBHOOK_URL || '',
  n8nWebhookUrlVente: process.env.N8N_WEBHOOK_URL_VENTE || '',
  n8nWebhookUrlPaiement: process.env.N8N_WEBHOOK_URL_PAIEMENT || '',
  n8nWebhookUrlClient: process.env.N8N_WEBHOOK_URL_CLIENT || '',
  n8nWebhookSecret: process.env.N8N_WEBHOOK_SECRET || '',
  // n8n entrant
  n8nInboundToken: process.env.N8N_INBOUND_TOKEN || '',
  n8nBaseUrl: process.env.N8N_BASE_URL || '',
  librechatUrl: process.env.LIBRECHAT_URL || '',
  // IA
  aiMode: (process.env.AI_MODE || 'openai').toLowerCase(), // openai | n8n
  aiApiUrl: process.env.AI_API_URL || '',
  aiApiKey: process.env.AI_API_KEY || '',
  aiModel: process.env.AI_MODEL || 'gpt-4o-mini',
  n8nAiWebhookUrl: process.env.N8N_AI_WEBHOOK_URL || '',
  aiIncludeContext: String(process.env.AI_INCLUDE_CONTEXT ?? 'true').toLowerCase() !== 'false',
};

/* ---------------------------------------------------------------------------
 * 2. Petits utilitaires
 * ------------------------------------------------------------------------ */
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const sum = (arr, fn = (x) => x) => arr.reduce((s, x) => s + (Number(fn(x)) || 0), 0);
const todayISO = () => new Date().toISOString().slice(0, 10);
const nowISO = () => new Date().toISOString();
const monthKey = (d) => String(d).slice(0, 7); // YYYY-MM
const MONTHS_FR = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
const monthLabel = (key) => {
  const [y, m] = String(key).split('-').map(Number);
  return m >= 1 && m <= 12 ? `${MONTHS_FR[m - 1]} ${String(y).slice(2)}` : key;
};
const pad = (n, w = 4) => String(n).padStart(w, '0');
const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);
const warn = (...a) => console.warn(`[${new Date().toISOString()}] ⚠`, ...a);
const clean = (v, max = 300) => String(v ?? '').trim().slice(0, max);
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : NaN; };

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (msg) => new ApiError(400, msg);
const notFound = (msg = 'Ressource introuvable') => new ApiError(404, msg);
const forbidden = (msg = 'Action réservée à l’administrateur') => new ApiError(403, msg);

/* ---------------------------------------------------------------------------
 * 3. Persistance (JSON atomique + sauvegarde de secours)
 * ------------------------------------------------------------------------ */
const DB_FILE = path.join(CFG.dataDir, 'db.json');
const DB_BAK = path.join(CFG.dataDir, 'db.json.bak');
const SECRET_FILE = path.join(CFG.dataDir, '.secret.key');

let db = { users: [], agents: [], clients: [], ventes: [], paiements: [], seq: { client: 0, vente: 0, paiement: 0 } };

function ensureDataDir() { fs.mkdirSync(CFG.dataDir, { recursive: true }); }

function loadDb() {
  ensureDataDir();
  for (const f of [DB_FILE, DB_BAK]) {
    try {
      if (!fs.existsSync(f)) continue;
      const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (parsed && Array.isArray(parsed.users)) {
        db = {
          users: parsed.users || [], agents: parsed.agents || [], clients: parsed.clients || [],
          ventes: parsed.ventes || [], paiements: parsed.paiements || [],
          seq: Object.assign({ client: 0, vente: 0, paiement: 0 }, parsed.seq || {}),
        };
        log(`Base chargée : ${db.users.length} utilisateurs, ${db.clients.length} clients, ${db.ventes.length} ventes (${path.basename(f)})`);
        return;
      }
    } catch (e) { warn(`Lecture de ${f} impossible : ${e.message}`); }
  }
  log('Nouvelle base de données initialisée');
}

let saveTimer = null;
function saveDb() {
  // Écriture atomique (tmp + rename) ; consolidation via microtask pour regrouper les écritures rapprochées
  if (saveTimer) return;
  saveTimer = queueMicrotask(() => {
    saveTimer = null;
    try {
      const tmp = DB_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
      if (fs.existsSync(DB_FILE)) fs.copyFileSync(DB_FILE, DB_BAK);
      fs.renameSync(tmp, DB_FILE);
    } catch (e) { warn(`Sauvegarde impossible : ${e.message}`); }
  });
}

// Clé de signature des sessions : APP_SECRET, sinon générée et persistée
let SECRET = CFG.secret;
function ensureSecret() {
  if (SECRET) return;
  try {
    if (fs.existsSync(SECRET_FILE)) SECRET = fs.readFileSync(SECRET_FILE, 'utf8').trim();
    if (!SECRET) {
      SECRET = crypto.randomBytes(48).toString('hex');
      fs.writeFileSync(SECRET_FILE, SECRET, { mode: 0o600 });
      warn('APP_SECRET non défini : une clé de session aléatoire a été générée dans', path.basename(SECRET_FILE));
    }
  } catch { SECRET = crypto.randomBytes(48).toString('hex'); }
}

/* ---------------------------------------------------------------------------
 * 4. Authentification : mots de passe scrypt + jetons HMAC
 * ------------------------------------------------------------------------ */
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pw), salt, 64).toString('hex');
  return { salt, hash };
}
function verifyPassword(pw, salt, hash) {
  try {
    const h = crypto.scryptSync(String(pw), salt, 64).toString('hex');
    return h.length === hash.length && crypto.timingSafeEqual(Buffer.from(h), Buffer.from(hash));
  } catch { return false; }
}

const sign = (data) => crypto.createHmac('sha256', SECRET).update(data).digest('base64url');
function issueToken(user) {
  const payload = { uid: user.id, username: user.username, name: user.name, role: user.role, exp: Date.now() + CFG.sessionHours * 3600 * 1000 };
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${data}.${sign(data)}`;
}
function verifyToken(token) {
  try {
    if (!token || !token.includes('.')) return null;
    const [data, sig] = token.split('.');
    if (sign(data) !== sig) return null; // HMAC comparaison : même longueur garantie
    const p = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!p || typeof p.exp !== 'number' || p.exp < Date.now()) return null;
    return p;
  } catch { return null; }
}

// Limitation des tentatives de connexion (anti force brute, en mémoire)
const loginAttempts = new Map();
function tooManyAttempts(ip) {
  const a = loginAttempts.get(ip);
  return !!a && a.count >= 8 && Date.now() < a.resetAt;
}
function registerFailure(ip) {
  const a = loginAttempts.get(ip) || { count: 0, resetAt: Date.now() + 15 * 60 * 1000 };
  a.count += 1;
  loginAttempts.set(ip, a);
}
function clearAttempts(ip) { loginAttempts.delete(ip); }

/* ---------------------------------------------------------------------------
 * 5. Domaine métier : ventes, paiements, dettes, agrégats
 * ------------------------------------------------------------------------ */
const userById = (id) => db.users.find((u) => u.id === id) || null;
const agentById = (id) => db.agents.find((a) => a.id === id) || null;
const clientById = (id) => db.clients.find((c) => c.id === id) || null;
const venteById = (id) => db.ventes.find((v) => v.id === id) || null;
const agentName = (id) => agentById(id)?.nom || '—';
const clientName = (id) => clientById(id)?.nom || '—';

function computeTotal(v) {
  const brut = sum(v.items || [], (it) => num(it.qte) * num(it.pu));
  return r2(Math.max(0, brut - (num(v.remise) || 0)));
}
const paidOf = (venteId) => r2(sum(db.paiements.filter((p) => p.venteId === venteId), (p) => p.montant));
const debtOf = (v) => r2(Math.max(0, v.total - paidOf(v.id)));

function publicVente(v) {
  const paye = paidOf(v.id);
  const dette = r2(Math.max(0, v.total - paye));
  const statut = dette <= 0.009 ? 'payee' : paye > 0 ? 'partielle' : 'impayee';
  return {
    ...v, paye, dette, statut,
    clientNom: clientName(v.clientId), agentNom: agentName(v.agentId),
    nbArticles: (v.items || []).length,
  };
}
function publicClient(c) {
  const ventes = db.ventes.filter((v) => v.clientId === c.id);
  const totalAchats = r2(sum(ventes, (v) => v.total));
  const totalPaye = r2(sum(ventes, (v) => paidOf(v.id)));
  return {
    ...c,
    nbAchats: ventes.length,
    totalAchats, totalPaye,
    dette: r2(Math.max(0, totalAchats - totalPaye)),
    derniereVente: ventes.map((v) => v.date).sort().pop() || null,
    agentNom: agentName(c.agentId),
  };
}
function lastDebtPaymentDate(clientId) {
  const ventes = db.ventes.filter((v) => v.clientId === clientId && debtOf(v) > 0.009);
  return ventes.map((v) => v.date).sort()[0] || null;
}

function nextNumero(kind) {
  db.seq[kind] = (db.seq[kind] || 0) + 1;
  const y = new Date().getFullYear();
  const prefix = kind === 'vente' ? 'FAC' : 'REC';
  return `${prefix}-${y}-${pad(db.seq[kind])}`;
}

/** Création d'une vente (utilisée par l'API et par le webhook n8n) */
function createVenteRaw({ clientId, agentId, date, items, remise, note, createdBy }) {
  const client = clientById(clientId);
  if (!client) throw bad('Client introuvable');
  const list = (items || []).filter((it) => clean(it.designation, 200));
  if (!list.length) throw bad('Ajoutez au moins un article avec une désignation');
  for (const it of list) {
    if (!(num(it.qte) > 0)) throw bad(`Quantité invalide pour « ${clean(it.designation, 60)} »`);
    if (!(num(it.pu) >= 0)) throw bad(`Prix unitaire invalide pour « ${clean(it.designation, 60)} »`);
  }
  const v = {
    id: crypto.randomUUID(), numero: nextNumero('vente'),
    clientId: client.id,
    agentId: agentById(agentId)?.id || client.agentId || null,
    date: /^\d{4}-\d{2}-\d{2}$/.test(String(date)) ? date : todayISO(),
    items: list.map((it) => ({ designation: clean(it.designation, 200), qte: r2(num(it.qte)), pu: r2(num(it.pu)) })),
    remise: r2(Math.max(0, num(remise) || 0)),
    note: clean(note, 500), total: 0,
    createdBy: createdBy || null, createdAt: nowISO(),
  };
  v.total = computeTotal(v);
  db.ventes.push(v);
  saveDb();
  postWebhook('vente:creee', publicVente(v));
  return v;
}

/** Création d'un paiement avec contrôle de la dette restante */
function createPaiementRaw({ venteId, date, montant, mode, reference, note, createdBy }) {
  const vente = venteById(venteId);
  if (!vente) throw bad('Vente (facture) introuvable');
  const m = num(montant);
  if (!(m > 0)) throw bad('Le montant doit être supérieur à 0');
  const dette = debtOf(vente);
  if (m > dette + 0.01) throw bad(`Montant supérieur à la dette restante de cette facture (${dette.toFixed(2)})`);
  const p = {
    id: crypto.randomUUID(), numero: nextNumero('paiement'),
    venteId: vente.id, clientId: vente.clientId,
    date: /^\d{4}-\d{2}-\d{2}$/.test(String(date)) ? date : todayISO(),
    montant: r2(m),
    mode: clean(mode, 40) || 'Espèces',
    reference: clean(reference, 80),
    note: clean(note, 300),
    createdBy: createdBy || null, createdAt: nowISO(),
  };
  db.paiements.push(p);
  saveDb();
  postWebhook('paiement:enregistre', { ...p, venteNumero: vente.numero, clientNom: clientName(vente.clientId), venteDette: debtOf(vente) });
  if (debtOf(vente) <= 0.009) postWebhook('dette:soldee', publicVente(vente));
  return p;
}

/** Encaissement FIFO : répartit un montant sur les plus vieilles dettes d'un client */
function fifoEncaissement(clientId, montant, opts = {}) {
  const client = clientById(clientId);
  if (!client) throw bad('Client introuvable');
  let reste = num(montant);
  if (!(reste > 0)) throw bad('Le montant doit être supérieur à 0');
  const created = [];
  const dettes = db.ventes
    .filter((v) => v.clientId === clientId && debtOf(v) > 0.009)
    .sort((a, b) => (a.date + a.numero).localeCompare(b.date + b.numero));
  for (const v of dettes) {
    if (reste <= 0.009) break;
    const m = Math.min(reste, debtOf(v));
    created.push(createPaiementRaw({ venteId: v.id, montant: m, ...opts }));
    reste = r2(reste - m);
  }
  if (!created.length) throw bad('Aucune dette ouverte pour ce client');
  if (reste > 0.009) {
    warn(`Encaissement FIFO : ${reste.toFixed(2)} non affecté (aucune dette suffisante)`);
  }
  return { paiements: created, nonAffecte: reste > 0.009 ? reste : 0 };
}

/* ---------------------------------------------------------------------------
 * 6. Statistiques
 * ------------------------------------------------------------------------ */
function lastMonths(n) {
  const out = [];
  const d = new Date();
  d.setDate(1);
  for (let i = n - 1; i >= 0; i--) {
    const x = new Date(d.getFullYear(), d.getMonth() - i, 1);
    out.push(`${x.getFullYear()}-${pad(x.getMonth() + 1, 2)}`);
  }
  return out;
}

function caOfMonth(mk) { return r2(sum(db.ventes.filter((v) => monthKey(v.date) === mk), (v) => v.total)); }
function encaisseOfMonth(mk) { return r2(sum(db.paiements.filter((p) => monthKey(p.date) === mk), (p) => p.montant)); }

function dashboardStats() {
  const labels = lastMonths(12);
  const mk = monthKey(todayISO());
  const ventesAvecDette = db.ventes.filter((v) => debtOf(v) > 0.009);
  const caTotal = r2(sum(db.ventes, (v) => v.total));
  const encaisseTotal = r2(sum(db.paiements, (p) => p.montant));
  const dettesTotal = r2(sum(db.ventes, (v) => debtOf(v)));

  const vieillessement = [
    { label: '0–30 jours', sum: 0 }, { label: '31–60 jours', sum: 0 },
    { label: '61–90 jours', sum: 0 }, { label: '+90 jours', sum: 0 },
  ];
  for (const v of ventesAvecDette) {
    const days = Math.floor((Date.now() - new Date(v.date + 'T00:00:00Z').getTime()) / 86400000);
    const d = debtOf(v);
    if (days <= 30) vieillessement[0].sum += d;
    else if (days <= 60) vieillessement[1].sum += d;
    else if (days <= 90) vieillessement[2].sum += d;
    else vieillessement[3].sum += d;
  }
  vieillessement.forEach((b) => { b.sum = r2(b.sum); });

  const dettesParAgent = db.agents.filter((a) => a.actif !== false).map((a) => {
    const ventes = db.ventes.filter((v) => v.agentId === a.id);
    return {
      agent: a.nom,
      ca: r2(sum(ventes, (v) => v.total)),
      encaisse: r2(sum(ventes, (v) => paidOf(v.id))),
      dette: r2(sum(ventes, (v) => debtOf(v))),
    };
  }).sort((a, b) => b.dette - a.dette);

  const topClientsDette = db.clients.map((c) => ({ nom: c.nom, code: c.code, dette: publicClient(c).dette }))
    .filter((c) => c.dette > 0.009).sort((a, b) => b.dette - a.dette).slice(0, 5);

  return {
    kpis: {
      caTotal, encaisseTotal, dettesTotal,
      tauxRecouvrement: caTotal > 0 ? r2((encaisseTotal / caTotal) * 100) : 0,
      nbClients: db.clients.length,
      nbClientsAvecDette: new Set(ventesAvecDette.map((v) => v.clientId)).size,
      nbVentes: db.ventes.length,
      caMois: caOfMonth(mk), encaisseMois: encaisseOfMonth(mk),
      panierMoyen: db.ventes.length ? r2(caTotal / db.ventes.length) : 0,
    },
    serie: { labels, ca: labels.map(caOfMonth), encaissements: labels.map(encaisseOfMonth) },
    vieillessement,
    dettesParAgent,
    topClientsDette,
    derniersVentes: db.ventes.slice(-6).reverse().map(publicVente),
    derniersPaiements: db.paiements.slice(-6).reverse().map((p) => ({
      ...p, clientNom: clientName(p.clientId), venteNumero: venteById(p.venteId)?.numero || '—',
    })),
  };
}

function agentStats() {
  const rows = db.agents.map((a) => {
    const ventes = db.ventes.filter((v) => v.agentId === a.id);
    const ca = r2(sum(ventes, (v) => v.total));
    const encaisse = r2(sum(ventes, (v) => paidOf(v.id)));
    const dette = r2(sum(ventes, (v) => debtOf(v)));
    return {
      id: a.id, nom: a.nom, telephone: a.telephone || '', email: a.email || '',
      actif: a.actif !== false,
      nbClients: db.clients.filter((c) => c.agentId === a.id).length,
      nbVentes: ventes.length,
      ca, encaisse, dette,
      tauxRecouvrement: ca > 0 ? r2((encaisse / ca) * 100) : 0,
      panierMoyen: ventes.length ? r2(ca / ventes.length) : 0,
    };
  }).sort((a, b) => b.ca - a.ca);
  return {
    agents: rows,
    totaux: {
      ca: r2(sum(rows, (r) => r.ca)),
      encaisse: r2(sum(rows, (r) => r.encaisse)),
      dette: r2(sum(rows, (r) => r.dette)),
      nbVentes: sum(rows, (r) => r.nbVentes),
      nbClients: sum(rows, (r) => r.nbClients),
    },
  };
}

function businessSummary() {
  const d = dashboardStats();
  const cur = CFG.currency;
  const f = (n) => `${n.toLocaleString('fr-FR')} ${cur}`;
  const top = d.topClientsDette.map((c) => `- ${c.nom} : dette ${f(c.dette)}`).join('\n') || '- aucun';
  const agents = d.dettesParAgent.map((a) => `- ${a.agent} : CA ${f(a.ca)}, encaissé ${f(a.encaisse)}, dette ${f(a.dette)}`).join('\n') || '- aucun';
  const age = d.vieillessement.map((b) => `${b.label}: ${f(b.sum)}`).join(' | ');
  return [
    `Date du jour : ${todayISO()}. Devise : ${cur}.`,
    `Indicateurs globaux — CA total : ${f(d.kpis.caTotal)} ; encaissé : ${f(d.kpis.encaisseTotal)} ; dettes restantes : ${f(d.kpis.dettesTotal)} ; taux de recouvrement : ${d.kpis.tauxRecouvrement} %.`,
    `Mois courant (${monthLabel(monthKey(todayISO()))}) — CA : ${f(d.kpis.caMois)} ; encaissé : ${f(d.kpis.encaisseMois)}.`,
    `Clients : ${d.kpis.nbClients} au total, ${d.kpis.nbClientsAvecDette} avec une dette. Factures : ${d.kpis.nbVentes}. Panier moyen : ${f(d.kpis.panierMoyen)}.`,
    `Vieillessement des dettes — ${age}`,
    `Top clients endettés :\n${top}`,
    `Performance par agent commercial :\n${agents}`,
  ].join('\n');
}

/* ---------------------------------------------------------------------------
 * 7. Webhooks n8n sortants (fire-and-forget)
 * ------------------------------------------------------------------------ */
const outboundHooks = () => [
  { url: CFG.n8nWebhookUrl, events: null }, // null = tous les événements
  { url: CFG.n8nWebhookUrlVente, events: ['vente:creee', 'vente:modifiee', 'vente:supprimee'] },
  { url: CFG.n8nWebhookUrlPaiement, events: ['paiement:enregistre', 'paiement:supprime', 'dette:soldee'] },
  { url: CFG.n8nWebhookUrlClient, events: ['client:cree', 'client:modifie', 'client:supprime'] },
].filter((h) => !!h.url);

async function sendHook(url, event, data) {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-secret': CFG.n8nWebhookSecret },
      body: JSON.stringify({ event, data, ts: nowISO(), app: CFG.appName }),
      signal: AbortSignal.timeout(6000),
    });
    log(`Webhook n8n → ${event} : ${res.status}`);
  } catch (e) { warn(`Webhook n8n ${event} échoué (${url}) : ${e.message}`); }
}
function postWebhook(event, data) {
  for (const h of outboundHooks()) {
    if (h.events === null || h.events.includes(event)) sendHook(h.url, event, data);
  }
}

/* ---------------------------------------------------------------------------
 * 8. Assistant IA : proxy compatible OpenAI ou agent n8n
 * ------------------------------------------------------------------------ */
const AI_SYSTEM = `Tu es l'assistant de gestion de ${CFG.appName}, une application qui gère les clients, les ventes (factures), les paiements et les dettes d'une entreprise commerciale.
Réponds toujours en français, de façon claire, concise et professionnelle.
Tu peux : analyser le chiffre d'affaires et les encaissements, expliquer les dettes restantes, comparer les agents commerciaux, conseiller des actions de recouvrement et aider l'utilisateur à utiliser l'application.
Si les données de gestion sont fournies, appuie-toi UNIQUEMENT sur elles pour les chiffres (ne les invente jamais).`;

async function aiChat(messages, includeContext) {
  const last = messages.filter((m) => m && m.role === 'user').map((m) => String(m.content || '')).pop();
  if (!last) throw bad('Message vide');

  if (CFG.aiMode === 'n8n') {
    if (!CFG.n8nAiWebhookUrl) throw new ApiError(503, 'Assistant IA non configuré : définissez N8N_AI_WEBHOOK_URL (AI_MODE=n8n).');
    const res = await fetch(CFG.n8nAiWebhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-secret': CFG.n8nWebhookSecret },
      body: JSON.stringify({
        message: last,
        history: messages.slice(-12).map((m) => ({ role: m.role, content: String(m.content || '') })),
        context: includeContext ? businessSummary() : null,
        ts: nowISO(),
      }),
      signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) throw new ApiError(502, `Le webhook IA n8n a répondu ${res.status}`);
    const j = await res.json().catch(() => ({}));
    const out = j.output ?? j.text ?? j.message ?? j.response ?? (typeof j === 'string' ? j : null);
    if (!out) throw new ApiError(502, 'Réponse du webhook IA n8n illisible (clé "output" attendue).');
    return String(out);
  }

  if (!CFG.aiApiUrl) throw new ApiError(503, 'Assistant IA non configuré : définissez AI_API_URL et AI_API_KEY (AI_MODE=openai).');
  const sys = AI_SYSTEM + (includeContext ? `\n\n=== Données de gestion actuelles ===\n${businessSummary()}` : '');
  const res = await fetch(CFG.aiApiUrl.replace(/\/+$/, '') + '/chat/completions', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(CFG.aiApiKey ? { authorization: `Bearer ${CFG.aiApiKey}` } : {}),
    },
    body: JSON.stringify({ model: CFG.aiModel, temperature: 0.4, messages: [{ role: 'system', content: sys }, ...messages.slice(-12).map((m) => ({ role: m.role, content: String(m.content || '') }))] }),
    signal: AbortSignal.timeout(90000),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new ApiError(502, `Le fournisseur IA a répondu ${res.status} : ${t.slice(0, 200)}`);
  }
  const j = await res.json().catch(() => ({}));
  const out = j?.choices?.[0]?.message?.content;
  if (!out) throw new ApiError(502, 'Réponse IA illisible (format OpenAI attendu).');
  return String(out);
}

/* ---------------------------------------------------------------------------
 * 9. Démarrage : administrateur + données de démonstration
 * ------------------------------------------------------------------------ */
function ensureUser() {
  const username = String(process.env.USER_USERNAME || '').trim().toLowerCase();
  const password = process.env.USER_PASSWORD || '';
  if (!username || !password || db.users.some((u) => u.username === username)) return;
  db.users.push({
    id: crypto.randomUUID(), username, name: process.env.USER_NAME || username,
    role: 'user', actif: true, ...hashPassword(password), createdAt: nowISO(),
  });
  saveDb();
}

function openapiSpec() {
  const str = { type: 'string' }, num = { type: 'number' };
  const properties = {
    action: { type: 'string', enum: ['ping', 'getStats', 'getAgents', 'getClients', 'getClient', 'getVentes', 'getDettes', 'createClient', 'createVente', 'createPaiement'] },
    nom: str, code: str, id: str, telephone: str, email: str, adresse: str, agentId: str,
    clientNom: str, clientId: str, clientCode: str, numero: str, venteId: str, mois: str, date: str, mode: str, reference: str,
    montant: num, remise: num, detteSeulement: { type: 'boolean' }, dettesSeulement: { type: 'boolean' },
    items: { type: 'array', items: { type: 'object', properties: { designation: str, qte: num, pu: num } } },
  };
  return {
    openapi: '3.1.0', info: { title: CFG.appName, version: '1.0.0' },
    servers: [{ url: process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 3000}` }],
    components: { securitySchemes: { jeton: { type: 'apiKey', in: 'header', name: 'x-webhook-token' } } },
    security: [{ jeton: [] }],
    paths: { '/api/hooks/n8n': { post: {
      operationId: 'gestion_commerciale', summary: 'Consulter les clients, ventes, dettes et statistiques, ou créer client, vente et paiement',
      requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['action'], properties } } } },
      responses: { 200: { description: 'OK' } },
    } } },
  };
}

function ensureAdmin() {
  if (db.users.some((u) => u.role === 'admin')) return;
  const { salt, hash } = hashPassword(CFG.adminPassword);
  db.users.push({
    id: crypto.randomUUID(), username: CFG.adminUsername.toLowerCase(), name: CFG.adminName,
    role: 'admin', actif: true, salt, hash, createdAt: nowISO(),
  });
  saveDb();
  log(`Administrateur créé : « ${CFG.adminUsername} » (mot de passe défini via ADMIN_PASSWORD)`);
}

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seedDemo() {
  if (db.ventes.length || db.clients.length) return;
  const rand = mulberry32(42);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  log('SEED_DEMO=true : création des données de démonstration…');

  const agentsIn = [
    { nom: 'Sophie Martin', telephone: '+225 07 55 12 34', email: 'sophie.martin@demo.local' },
    { nom: 'Karim Benali', telephone: '+225 05 61 45 89', email: 'karim.benali@demo.local' },
    { nom: 'Awa Diop', telephone: '+225 01 23 78 56', email: 'awa.diop@demo.local' },
    { nom: 'Paul Dubois', telephone: '+225 07 89 34 21', email: 'paul.dubois@demo.local' },
  ];
  for (const a of agentsIn) db.agents.push({ id: crypto.randomUUID(), ...a, actif: true, createdAt: nowISO() });

  const clientsIn = [
    { nom: 'Boutique Étoile', code: 'CLI-0001', telephone: '+225 27 21 45 60', email: 'contact@etoile.demo', adresse: 'Rue du Commerce, Abidjan' },
    { nom: 'Marché du Centre', code: 'CLI-0002', telephone: '+225 27 21 88 12', email: 'marche.centre@demo', adresse: 'Avenue 6, Cocody' },
    { nom: 'Éts Diallo & Fils', code: 'CLI-0003', telephone: '+225 05 44 21 09', email: 'diallo@demo', adresse: 'Zone 4, Treichville' },
    { nom: 'Superette Aman', code: 'CLI-0004', telephone: '+225 07 12 55 44', email: 'aman@demo', adresse: 'Boulevard Lagunaire' },
    { nom: 'BTP Sahel', code: 'CLI-0005', telephone: '+225 01 98 76 54', email: 'btp.sahel@demo', adresse: 'Route de Bingerville' },
    { nom: 'Pharmacie Centrale', code: 'CLI-0006', telephone: '+225 27 22 33 44', email: 'pharma@demo', adresse: 'Place de la République' },
    { nom: 'Coopérative Agricole', code: 'CLI-0007', telephone: '+225 05 77 66 55', email: 'coop@demo', adresse: 'Km 8, route de Dabou' },
    { nom: 'Boulangerie Lumière', code: 'CLI-0008', telephone: '+225 07 33 22 11', email: 'lumiere@demo', adresse: 'Quartier235, Yopougon' },
  ];
  for (const c of clientsIn) db.clients.push({ id: crypto.randomUUID(), agentId: pick(db.agents).id, actif: true, createdAt: nowISO(), ...c });

  const catalogue = [
    { designation: 'Ciment 50 kg', pu: 4500 }, { designation: 'Sac de riz 25 kg', pu: 14000 },
    { designation: "Carton d'huile 12x1L", pu: 21000 }, { designation: 'Paquet de sucre 1 kg', pu: 1200 },
    { designation: 'Fer à béton 12 mm', pu: 6800 }, { designation: "Pack d'eau 24x50 cl", pu: 3200 },
    { designation: 'Sac de farine 50 kg', pu: 18500 }, { designation: 'Peinture 20 L', pu: 39000 },
    { designation: 'Tuiles (lot de 100)', pu: 25500 }, { designation: 'Huile moteur 5 L', pu: 12500 },
  ];
  const modes = ['Espèces', 'Mobile Money', 'Virement', 'Chèque'];

  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  for (let back = 7; back >= 0; back--) {
    const monthStart = new Date(now.getFullYear(), now.getMonth() - back, 1);
    const daysInMonth = new Date(monthStart.getFullYear(), monthStart.getMonth() + 1, 0).getDate();
    const nb = 4 + Math.floor(rand() * 4);
    for (let k = 0; k < nb; k++) {
      let day = 1 + Math.floor(rand() * daysInMonth);
      let d = new Date(monthStart.getFullYear(), monthStart.getMonth(), Math.min(day, daysInMonth));
      if (d > today) d = today;
      const items = [];
      const nbItems = 1 + Math.floor(rand() * 3);
      for (let i = 0; i < nbItems; i++) {
        const c = pick(catalogue);
        items.push({ designation: c.designation, qte: 1 + Math.floor(rand() * 15), pu: c.pu });
      }
      const brut = sum(items, (it) => it.qte * it.pu);
      const remise = rand() < 0.2 ? r2(brut * 0.03) : 0;
      const v = {
        id: crypto.randomUUID(), numero: nextNumero('vente'),
        clientId: pick(db.clients).id, agentId: pick(db.agents).id,
        date: `${d.getFullYear()}-${pad(d.getMonth() + 1, 2)}-${pad(d.getDate(), 2)}`,
        items, remise, note: '', total: r2(Math.max(0, brut - remise)), createdAt: nowISO(),
      };
      db.ventes.push(v);
      // Paiements : 55 % solde, 25 % partiel, 20 % rien → des dettes réalistes
      const roll = rand();
      let montant = 0;
      if (roll < 0.55) montant = v.total;
      else if (roll < 0.8) montant = r2(v.total * (0.3 + rand() * 0.4));
      if (montant > 0) {
        let pd = new Date(d.getTime() + Math.floor(rand() * 6) * 86400000);
        if (pd > today) pd = today;
        db.paiements.push({
          id: crypto.randomUUID(), numero: nextNumero('paiement'),
          venteId: v.id, clientId: v.clientId,
          date: `${pd.getFullYear()}-${pad(pd.getMonth() + 1, 2)}-${pad(pd.getDate(), 2)}`,
          montant, mode: pick(modes),
          reference: '', note: '', createdAt: nowISO(),
        });
      }
    }
  }
  db.users.push({
    id: crypto.randomUUID(), username: 'vendeur', name: 'Compte Démo (vendeur)',
    role: 'user', actif: true, ...hashPassword('vendeur123'), createdAt: nowISO(),
  });
  saveDb();
  log(`Démo créée : ${db.agents.length} agents, ${db.clients.length} clients, ${db.ventes.length} ventes, ${db.paiements.length} paiements. Compte user : vendeur / vendeur123`);
}

/* ---------------------------------------------------------------------------
 * 10. Serveur HTTP : routage
 * ------------------------------------------------------------------------ */
const INDEX_HTML = path.join(__dirname, 'index.html');

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...corsHeaders(),
  });
  res.end(body);
}
function corsHeaders() {
  const o = CFG.corsOrigin === '*' ? '*' : CFG.corsOrigin;
  return {
    'access-control-allow-origin': o,
    'access-control-allow-headers': 'content-type, authorization, x-webhook-token, x-webhook-secret',
    'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
  };
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 2_000_000) { reject(bad('Corps de requête trop volumineux')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(bad('JSON invalide')); }
    });
    req.on('error', reject);
  });
}
function currentUser(req) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  const p = verifyToken(token);
  if (!p) return null;
  const u = userById(p.uid);
  return u && u.actif !== false ? u : null;
}
const requireAuth = (req) => { const u = currentUser(req); if (!u) throw new ApiError(401, 'Session expirée, reconnectez-vous'); return u; };
const requireAdmin = (req) => { const u = requireAuth(req); if (u.role !== 'admin') throw forbidden(); return u; };

function publicUser(u) { return { id: u.id, username: u.username, name: u.name, role: u.role, actif: u.actif !== false, createdAt: u.createdAt }; }

/* ------------------------- routeurs ------------------------------------- */
async function handleApi(req, res, url) {
  const { pathname: p } = url;
  const m = req.method;
  const q = url.searchParams;

  /* ---- public ---- */
  if (m === 'GET' && p === '/api/health') {
    return send(res, 200, {
      ok: true, app: CFG.appName, version: CFG.version, uptime: Math.round(process.uptime()),
      data: { users: db.users.length, agents: db.agents.length, clients: db.clients.length, ventes: db.ventes.length, paiements: db.paiements.length },
    });
  }
  if (m === 'GET' && p === '/api/config') {
    return send(res, 200, {
      appName: CFG.appName, currency: CFG.currency, version: CFG.version,
      n8n: {
        baseUrl: CFG.n8nBaseUrl,
        outboundEnabled: outboundHooks().length > 0,
        inboundEnabled: !!CFG.n8nInboundToken,
        librechatUrl: CFG.librechatUrl,
      },
      ai: {
        enabled: CFG.aiMode === 'n8n' ? !!CFG.n8nAiWebhookUrl : (!!CFG.aiApiUrl && !!CFG.aiApiKey) || (CFG.aiApiUrl && CFG.aiMode === 'openai'),
        mode: CFG.aiMode, model: CFG.aiModel,
        includeContext: CFG.aiIncludeContext,
      },
      demoUserHint: db.users.some((u) => u.username === 'vendeur'),
    });
  }
  if (m === 'POST' && p === '/api/login') {
    const ip = req.socket.remoteAddress || '?';
    if (tooManyAttempts(ip)) throw new ApiError(429, 'Trop de tentatives. Réessayez dans 15 minutes.');
    const body = await readBody(req);
    const username = clean(body.username, 60).toLowerCase();
    const u = db.users.find((x) => x.username.toLowerCase() === username);
    if (!u || u.actif === false || !verifyPassword(clean(body.password, 200), u.salt, u.hash)) {
      registerFailure(ip);
      throw new ApiError(401, 'Identifiants incorrects');
    }
    clearAttempts(ip);
    return send(res, 200, { token: issueToken(u), user: publicUser(u) });
  }

  if (m === 'GET' && p === '/api/openapi.json') return send(res, 200, openapiSpec());

  /* ---- webhook n8n entrant ---- */
  if (p === '/api/hooks/n8n' && m === 'POST') {
    if (!CFG.n8nInboundToken) throw forbidden('Webhook n8n désactivé : définissez N8N_INBOUND_TOKEN');
    const body = await readBody(req); // lecture unique du corps (jeton dans l'en-tête, l'URL ou le corps)
    const t = req.headers['x-webhook-token'] || q.get('token') || body.token;
    if (clean(t, 200) !== CFG.n8nInboundToken) throw forbidden('Jeton webhook invalide');
    return send(res, 200, handleHookAction(body));
  }

  /* ---- authentifié ---- */
  const me = requireAuth(req);

  if (m === 'GET' && p === '/api/me') return send(res, 200, publicUser(me));

  /* ---- utilisateurs (admin) ---- */
  if (p === '/api/users' || p.startsWith('/api/users/')) {
    requireAdmin(req);
    if (m === 'GET' && p === '/api/users') return send(res, 200, db.users.map(publicUser));
    if (m === 'POST' && p === '/api/users') {
      const b = await readBody(req);
      const username = clean(b.username, 60).toLowerCase();
      if (!/^[a-z0-9._-]{3,}$/.test(username)) throw bad('Identifiant : 3 caractères min (lettres, chiffres, . _ -)');
      if (db.users.some((x) => x.username.toLowerCase() === username)) throw bad('Identifiant déjà utilisé');
      if (!clean(b.password, 200) || clean(b.password, 200).length < 6) throw bad('Mot de passe : 6 caractères minimum');
      const { salt, hash } = hashPassword(clean(b.password, 200));
      const u = { id: crypto.randomUUID(), username, name: clean(b.name, 120) || username, role: b.role === 'admin' ? 'admin' : 'user', actif: b.actif !== false, salt, hash, createdAt: nowISO() };
      db.users.push(u); saveDb();
      return send(res, 201, publicUser(u));
    }
    const uid = p.split('/')[3];
    const target = userById(uid);
    if (!target) throw notFound('Utilisateur introuvable');
    if (m === 'PUT') {
      const b = await readBody(req);
      const lastAdmin = target.role === 'admin' && db.users.filter((u) => u.role === 'admin' && u.actif !== false).length === 1;
      if (b.role === 'user' && lastAdmin) throw bad('Impossible de rétrograder le dernier administrateur actif');
      if (b.actif === false && lastAdmin) throw bad('Impossible de désactiver le dernier administrateur actif');
      if (b.name !== undefined) target.name = clean(b.name, 120) || target.name;
      if (b.role !== undefined) target.role = b.role === 'admin' ? 'admin' : 'user';
      if (b.actif !== undefined) target.actif = b.actif !== false;
      if (clean(b.password, 200)) {
        if (clean(b.password, 200).length < 6) throw bad('Mot de passe : 6 caractères minimum');
        Object.assign(target, hashPassword(clean(b.password, 200)));
      }
      saveDb();
      return send(res, 200, publicUser(target));
    }
    if (m === 'DELETE') {
      if (target.id === me.id) throw bad('Vous ne pouvez pas supprimer votre propre compte');
      if (target.role === 'admin' && db.users.filter((u) => u.role === 'admin').length === 1) throw bad('Impossible de supprimer le dernier administrateur');
      db.users = db.users.filter((u) => u.id !== uid);
      saveDb();
      return send(res, 200, { ok: true });
    }
  }

  /* ---- agents ---- */
  if (p === '/api/agents' || p.startsWith('/api/agents/')) {
    if (m === 'GET' && p === '/api/agents') return send(res, 200, db.agents.map((a) => ({ ...a, actif: a.actif !== false })));
    if (m !== 'GET') requireAdmin(req);
    if (m === 'POST' && p === '/api/agents') {
      const b = await readBody(req);
      const nom = clean(b.nom, 120);
      if (!nom) throw bad('Le nom de l’agent est obligatoire');
      const a = { id: crypto.randomUUID(), nom, telephone: clean(b.telephone, 40), email: clean(b.email, 120), actif: b.actif !== false, createdAt: nowISO() };
      db.agents.push(a); saveDb();
      return send(res, 201, a);
    }
    const aid = p.split('/')[3];
    const agent = agentById(aid);
    if (!agent) throw notFound('Agent introuvable');
    if (m === 'PUT') {
      const b = await readBody(req);
      if (b.nom !== undefined) { const nom = clean(b.nom, 120); if (!nom) throw bad('Le nom ne peut pas être vide'); agent.nom = nom; }
      if (b.telephone !== undefined) agent.telephone = clean(b.telephone, 40);
      if (b.email !== undefined) agent.email = clean(b.email, 120);
      if (b.actif !== undefined) agent.actif = b.actif !== false;
      saveDb();
      return send(res, 200, agent);
    }
    if (m === 'DELETE') {
      if (db.clients.some((c) => c.agentId === aid)) throw bad('Impossible de supprimer : des clients sont rattachés à cet agent');
      db.agents = db.agents.filter((a) => a.id !== aid);
      saveDb();
      return send(res, 200, { ok: true });
    }
  }

  /* ---- clients ---- */
  if (p === '/api/clients' || p.startsWith('/api/clients/')) {
    if (m === 'GET' && p === '/api/clients') {
      return send(res, 200, db.clients.map(publicClient).sort((a, b) => a.nom.localeCompare(b.nom)));
    }
    if (m === 'POST' && p === '/api/clients') {
      const b = await readBody(req);
      const nom = clean(b.nom, 160);
      if (!nom) throw bad('Le nom du client est obligatoire');
      db.seq.client += 1;
      const c = {
        id: crypto.randomUUID(),
        code: clean(b.code, 30) || `CLI-${pad(db.seq.client)}`,
        nom, telephone: clean(b.telephone, 40), email: clean(b.email, 120),
        adresse: clean(b.adresse, 300),
        agentId: agentById(b.agentId)?.id || null,
        actif: b.actif !== false, createdAt: nowISO(),
      };
      db.clients.push(c); saveDb();
      postWebhook('client:cree', publicClient(c));
      return send(res, 201, publicClient(c));
    }
    const cid = p.split('/')[3];
    const client = clientById(cid);
    if (!client) throw notFound('Client introuvable');

    if (m === 'GET' && p.endsWith('/historique')) {
      const ventes = db.ventes.filter((v) => v.clientId === cid).sort((a, b) => b.date.localeCompare(a.date)).map(publicVente);
      const paiements = db.paiements.filter((x) => x.clientId === cid).sort((a, b) => b.date.localeCompare(a.date))
        .map((x) => ({ ...x, venteNumero: venteById(x.venteId)?.numero || '—' }));
      return send(res, 200, { client: publicClient(client), ventes, paiements });
    }
    if (m === 'GET') return send(res, 200, publicClient(client));
    if (m === 'PUT') {
      const b = await readBody(req);
      if (b.nom !== undefined) { const nom = clean(b.nom, 160); if (!nom) throw bad('Le nom ne peut pas être vide'); client.nom = nom; }
      if (b.telephone !== undefined) client.telephone = clean(b.telephone, 40);
      if (b.email !== undefined) client.email = clean(b.email, 120);
      if (b.adresse !== undefined) client.adresse = clean(b.adresse, 300);
      if (b.agentId !== undefined) client.agentId = agentById(b.agentId)?.id || null;
      if (b.actif !== undefined) client.actif = b.actif !== false;
      saveDb();
      postWebhook('client:modifie', publicClient(client));
      return send(res, 200, publicClient(client));
    }
    if (m === 'DELETE') {
      requireAdmin(req);
      if (db.ventes.some((v) => v.clientId === cid)) throw bad('Impossible de supprimer : ce client a des ventes enregistrées');
      db.clients = db.clients.filter((c) => c.id !== cid);
      saveDb();
      return send(res, 200, { ok: true });
    }
  }

  /* ---- ventes ---- */
  if (p === '/api/ventes' || p.startsWith('/api/ventes/')) {
    if (m === 'GET' && p === '/api/ventes') {
      let list = db.ventes;
      if (q.get('clientId')) list = list.filter((v) => v.clientId === q.get('clientId'));
      if (q.get('agentId')) list = list.filter((v) => v.agentId === q.get('agentId'));
      if (q.get('mois')) list = list.filter((v) => monthKey(v.date) === q.get('mois'));
      return send(res, 200, list.sort((a, b) => (b.date + b.numero).localeCompare(a.date + a.numero)).map(publicVente));
    }
    if (m === 'POST' && p === '/api/ventes') {
      const b = await readBody(req);
      const v = createVenteRaw({ clientId: b.clientId, agentId: b.agentId, date: b.date, items: b.items, remise: b.remise, note: b.note, createdBy: me.id });
      return send(res, 201, publicVente(v));
    }
    const vid = p.split('/')[3];
    const vente = venteById(vid);
    if (!vente) throw notFound('Vente introuvable');
    if (m === 'GET') return send(res, 200, publicVente(vente));
    if (m === 'PUT') {
      const b = await readBody(req);
      if (b.clientId !== undefined) {
        if (!clientById(b.clientId)) throw bad('Client introuvable');
        vente.clientId = b.clientId;
      }
      if (b.agentId !== undefined) vente.agentId = agentById(b.agentId)?.id || null;
      if (b.date !== undefined) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.date))) throw bad('Date invalide (YYYY-MM-DD)');
        vente.date = b.date;
      }
      if (b.items !== undefined) vente.items = b.items;
      if (b.remise !== undefined) vente.remise = r2(Math.max(0, num(b.remise) || 0));
      if (b.note !== undefined) vente.note = clean(b.note, 500);
      vente.total = computeTotal(vente);
      saveDb();
      postWebhook('vente:modifiee', publicVente(vente));
      return send(res, 200, publicVente(vente));
    }
    if (m === 'DELETE') {
      requireAdmin(req);
      if (db.paiements.some((x) => x.venteId === vid)) throw bad('Impossible de supprimer : des paiements sont rattachés à cette vente');
      const pub = publicVente(vente);
      db.ventes = db.ventes.filter((v) => v.id !== vid);
      saveDb();
      postWebhook('vente:supprimee', pub);
      return send(res, 200, { ok: true });
    }
  }

  /* ---- paiements ---- */
  if (p === '/api/paiements' || p.startsWith('/api/paiements/')) {
    if (m === 'GET' && p === '/api/paiements') {
      let list = db.paiements;
      if (q.get('venteId')) list = list.filter((x) => x.venteId === q.get('venteId'));
      if (q.get('clientId')) list = list.filter((x) => x.clientId === q.get('clientId'));
      if (q.get('mois')) list = list.filter((x) => monthKey(x.date) === q.get('mois'));
      return send(res, 200, list.sort((a, b) => (b.date + b.numero).localeCompare(a.date + a.numero))
        .map((x) => ({ ...x, clientNom: clientName(x.clientId), venteNumero: venteById(x.venteId)?.numero || '—', agentNom: agentName(venteById(x.venteId)?.agentId) })));
    }
    if (m === 'POST' && p === '/api/paiements') {
      const b = await readBody(req);
      if (b.clientId && !b.venteId && clean(b.mode, 40).length) {
        // Encaissement global réparti FIFO sur les plus vieilles dettes du client
        const r = fifoEncaissement(b.clientId, b.montant, { date: b.date, mode: b.mode, reference: b.reference, note: b.note, createdBy: me.id });
        return send(res, 201, r);
      }
      const p = createPaiementRaw({ venteId: b.venteId, date: b.date, montant: b.montant, mode: b.mode, reference: b.reference, note: b.note, createdBy: me.id });
      return send(res, 201, p);
    }
    const pid = p.split('/')[3];
    const paiement = db.paiements.find((x) => x.id === pid);
    if (!paiement) throw notFound('Paiement introuvable');
    if (m === 'DELETE') {
      requireAdmin(req);
      const pub = { ...paiement, venteNumero: venteById(paiement.venteId)?.numero || '—' };
      db.paiements = db.paiements.filter((x) => x.id !== pid);
      saveDb();
      postWebhook('paiement:supprime', pub);
      return send(res, 200, { ok: true });
    }
  }

  /* ---- statistiques ---- */
  if (m === 'GET' && p === '/api/stats/dashboard') return send(res, 200, dashboardStats());
  if (m === 'GET' && p === '/api/stats/agents') return send(res, 200, agentStats());

  /* ---- IA ---- */
  if (m === 'POST' && p === '/api/ai/chat') {
    const b = await readBody(req);
    const messages = Array.isArray(b.messages) ? b.messages.slice(-20) : [];
    if (!messages.length) throw bad('Aucun message');
    const includeContext = b.includeContext !== false && CFG.aiIncludeContext;
    const answer = await aiChat(messages, includeContext);
    return send(res, 200, { answer });
  }

  /* ---- test webhooks n8n (admin) ---- */
  if (m === 'POST' && p === '/api/n8n/test') {
    requireAdmin(req);
    const hooks = outboundHooks();
    if (!hooks.length) throw bad('Aucune URL de webhook n8n configurée (N8N_WEBHOOK_URL…)');
    const results = await Promise.all(hooks.map(async (h) => {
      try {
        const res2 = await fetch(h.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-webhook-secret': CFG.n8nWebhookSecret },
          body: JSON.stringify({ event: 'test', data: { message: 'Test de connexion depuis ' + CFG.appName }, ts: nowISO() }),
          signal: AbortSignal.timeout(6000),
        });
        return { url: h.url, ok: res2.ok, status: res2.status };
      } catch (e) { return { url: h.url, ok: false, status: 0, error: e.message }; }
    }));
    return send(res, 200, { results });
  }

  throw notFound('Endpoint inconnu');
}

/* ---- actions pilotables par n8n ---------------------------------------- */
function handleHookAction(body) {
  const action = clean(body?.action, 40);
  const done = (data) => ({ ok: true, action, data });
  switch (action) {
    case 'ping':
      return done({ pong: true, app: CFG.appName, version: CFG.version, time: nowISO() });
    case 'getStats':
      return done(dashboardStats());
    case 'getAgents':
      return done(agentStats());
    case 'getClients': {
      let list = db.clients.map(publicClient);
      if (body.detteSeulement) list = list.filter((c) => c.dette > 0.009);
      return done(list.sort((a, b) => b.dette - a.dette));
    }
    case 'getClient': {
      const c = body.id ? clientById(body.id) : db.clients.find((x) => x.code === clean(body.code, 30) || x.nom.toLowerCase() === clean(body.nom, 160).toLowerCase());
      if (!c) throw notFound('Client introuvable');
      const ventes = db.ventes.filter((v) => v.clientId === c.id).map(publicVente);
      return done({ client: publicClient(c), ventes, paiements: db.paiements.filter((x) => x.clientId === c.id) });
    }
    case 'getVentes': {
      let list = db.ventes.map(publicVente);
      if (body.clientId) list = list.filter((v) => v.clientId === body.clientId);
      if (body.agentId) list = list.filter((v) => v.agentId === body.agentId);
      if (body.mois) list = list.filter((v) => monthKey(v.date) === body.mois);
      if (body.dettesSeulement) list = list.filter((v) => v.dette > 0.009);
      return done(list);
    }
    case 'getDettes': {
      const dettes = db.ventes.filter((v) => debtOf(v) > 0.009)
        .map((v) => ({ numero: v.numero, date: v.date, clientId: v.clientId, clientNom: clientName(v.clientId), agentNom: agentName(v.agentId), total: v.total, paye: paidOf(v.id), dette: debtOf(v) }))
        .sort((a, b) => b.dette - a.dette);
      return done({ total: r2(sum(dettes, (d) => d.dette)), nombre: dettes.length, dettes });
    }
    case 'createClient': {
      const nom = clean(body.nom, 160);
      if (!nom) throw bad('Champ "nom" obligatoire');
      db.seq.client += 1;
      const c = {
        id: crypto.randomUUID(), code: clean(body.code, 30) || `CLI-${pad(db.seq.client)}`,
        nom, telephone: clean(body.telephone, 40), email: clean(body.email, 120), adresse: clean(body.adresse, 300),
        agentId: agentById(body.agentId)?.id || null, actif: true, createdAt: nowISO(),
      };
      db.clients.push(c); saveDb();
      postWebhook('client:cree', publicClient(c));
      return done(publicClient(c));
    }
    case 'createVente': {
      let clientId = body.clientId;
      if (!clientId && (body.clientNom || body.clientCode)) {
        const c = db.clients.find((x) => (body.clientCode && x.code === clean(body.clientCode, 30)) || (body.clientNom && x.nom.toLowerCase() === clean(body.clientNom, 160).toLowerCase()));
        if (!c) throw notFound('Client introuvable (clientNom/clientCode)');
        clientId = c.id;
      }
      const v = createVenteRaw({ clientId, agentId: body.agentId, date: body.date, items: body.items, remise: body.remise, note: body.note });
      return done(publicVente(v));
    }
    case 'createPaiement': {
      if (body.clientId && !body.venteId && !body.numero) {
        return done(fifoEncaissement(body.clientId, body.montant, { date: body.date, mode: body.mode, reference: body.reference, note: body.note }));
      }
      let venteId = body.venteId;
      if (!venteId && body.numero) {
        const v = db.ventes.find((x) => x.numero === clean(body.numero, 40));
        if (!v) throw notFound('Facture introuvable (numero)');
        venteId = v.id;
      }
      const p = createPaiementRaw({ venteId, date: body.date, montant: body.montant, mode: body.mode, reference: body.reference, note: body.note });
      return done(p);
    }
    default:
      throw bad(`Action inconnue « ${action || '(vide)'} ». Actions : ping, getStats, getAgents, getClients, getClient, getVentes, getDettes, createClient, createVente, createPaiement.`);
  }
}

/* ---- serveur + fichiers statiques -------------------------------------- */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders());
      return res.end();
    }
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);

    // Interface web : index.html pour tout le reste (SPA)
    if (req.method !== 'GET' && req.method !== 'HEAD') throw bad('Méthode non autorisée');
    const html = fs.readFileSync(INDEX_HTML);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(req.method === 'HEAD' ? undefined : html);
  } catch (e) {
    const status = e instanceof ApiError ? e.status : 500;
    if (status === 500) warn('Erreur serveur :', e);
    if (!res.headersSent) send(res, status, { error: e.message || 'Erreur interne' });
    else res.end();
  }
});

/* ---------------------------------------------------------------------------
 * 11. Démarrage
 * ------------------------------------------------------------------------ */
ensureDataDir();
ensureSecret();
loadDb();
ensureAdmin();
ensureUser();
if (CFG.seedDemo) seedDemo();

server.listen(CFG.port, CFG.host, () => {
  log(`${CFG.appName} v${CFG.version} démarré → http://${CFG.host === '0.0.0.0' ? 'localhost' : CFG.host}:${CFG.port}`);
  log(`Données : ${CFG.dataDir} | IA : ${CFG.aiMode} | n8n sortant : ${outboundHooks().length} webhook(s) | n8n entrant : ${CFG.n8nInboundToken ? 'actif' : 'désactivé'}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { log('Arrêt…'); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1500); });
}
