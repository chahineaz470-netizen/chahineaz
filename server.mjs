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
  version: '1.1.1',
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
  // Recouvrement (options du « Suivi du recouvrement »)
  cashMinPayments: Math.max(1, Number(process.env.CASH_MIN_PAYMENTS || 3)),  // nb de paiements espèces pour être « habituellement en espèces »
  journalMax: Math.max(50, Number(process.env.JOURNAL_MAX || 1000)),         // lignes conservées dans le journal
  ageYellowDays: Number(process.env.AGE_YELLOW_DAYS || 30),                  // jaune : 30–59 j
  ageOrangeDays: Number(process.env.AGE_ORANGE_DAYS || 60),                  // orange : 60–89 j
  ageRedDays: Number(process.env.AGE_RED_DAYS || 90),                        // rouge : ≥ 90 j
};

/* ---------------------------------------------------------------------------
 * 2. Petits utilitaires
 * ------------------------------------------------------------------------ */
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const sum = (arr, fn = (x) => x) => arr.reduce((s, x) => s + (Number(fn(x)) || 0), 0);
const todayISO = () => new Date().toISOString().slice(0, 10);
const nowISO = () => new Date().toISOString();
const validDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''))
  && !Number.isNaN(new Date(d + 'T00:00:00Z').getTime())
  && new Date(d + 'T00:00:00Z').toISOString().slice(0, 10) === d;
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

let db = { users: [], agents: [], clients: [], ventes: [], paiements: [], factures: [], journal: [], meta: {}, seq: { client: 0, vente: 0, paiement: 0 } };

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
          factures: parsed.factures || [], journal: parsed.journal || [], meta: parsed.meta || {},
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
  creditCache.clear(); // données modifiées : recalcul des affectations de retours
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

// Journal d'activité (traçabilité de toutes les opérations, style « Suivi du recouvrement »)
function logAct(actor, action, detail = '') {
  try {
    db.journal.push({ ts: nowISO(), actor: String(actor || 'système'), action: String(action || ''), detail: String(detail || '').slice(0, 500) });
    if (db.journal.length > CFG.journalMax) db.journal = db.journal.slice(-CFG.journalMax);
    saveDb();
  } catch (e) { warn('Journal :', e.message); }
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
const isRetour = (v) => v.type === 'Retour';

/* -- retours (avoirs) : crédits client répartis FIFO sur les BL les plus anciens --
 * Règle (identique au « Suivi du recouvrement ») : les paiements ET les retours
 * soldent les BL du plus ancien au plus récent (date, puis n°). Un retour est un
 * avoir compté négativement : il réduit la dette du client, il n'est pas payable. */
const creditCache = new Map(); // clientId -> { alloc, libre, total }
function creditsOfClient(clientId) {
  if (creditCache.has(clientId)) return creditCache.get(clientId);
  const bls = db.ventes
    .filter((v) => v.clientId === clientId && !isRetour(v))
    .sort((a, b) => (a.date + a.numero).localeCompare(b.date + b.numero))
    .map((v) => ({ id: v.id, reste: r2(v.total - paidOf(v.id)) }));
  const rets = db.ventes.filter((v) => v.clientId === clientId && isRetour(v))
    .sort((a, b) => (a.date + a.numero).localeCompare(b.date + b.numero));
  const alloc = {};
  let libre = 0;
  for (const rt of rets) {
    let amt = r2(Math.abs(rt.total));
    for (const b of bls) {
      if (amt <= 0.009) break;
      if (b.reste <= 0.009) continue;
      const m = Math.min(amt, b.reste);
      alloc[b.id] = r2((alloc[b.id] || 0) + m);
      b.reste = r2(b.reste - m);
      amt = r2(amt - m);
    }
    libre = r2(libre + amt); // crédit client non encore consommé
  }
  const out = { alloc, libre, total: r2(sum(rets, (r) => Math.abs(r.total))) };
  creditCache.set(clientId, out);
  return out;
}
const creditsOn = (venteId, clientId) => r2(creditsOfClient(clientId).alloc[venteId] || 0);
function debtOf(v) {
  if (isRetour(v)) return 0;
  return r2(Math.max(0, v.total - paidOf(v.id) - creditsOn(v.id, v.clientId)));
}

function publicVente(v) {
  const paye = paidOf(v.id);
  const credits = isRetour(v) ? 0 : creditsOn(v.id, v.clientId);
  const dette = isRetour(v) ? 0 : r2(Math.max(0, v.total - paye - credits));
  const statut = isRetour(v) ? 'retour' : dette <= 0.009 ? 'payee' : (paye + credits) > 0 ? 'partielle' : 'impayee';
  return {
    ...v, paye, credits, dette, statut,
    clientNom: clientName(v.clientId), agentNom: agentName(v.agentId),
    nbArticles: (v.items || []).length,
  };
}
function publicClient(c) {
  const ventes = db.ventes.filter((v) => v.clientId === c.id);
  const bls = ventes.filter((v) => !isRetour(v));
  const retours = ventes.filter((v) => isRetour(v));
  return {
    ...c,
    nbAchats: bls.length,
    totalAchats: r2(sum(bls, (v) => v.total)),
    totalRetours: r2(sum(retours, (v) => Math.abs(v.total))),
    totalPaye: r2(sum(bls, (v) => paidOf(v.id))),
    dette: r2(sum(bls, (v) => debtOf(v))),
    creditDisponible: creditsOfClient(c.id).libre,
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
  const prefix = kind === 'vente' ? 'FAC' : kind === 'retour' ? 'RET' : 'REC';
  return `${prefix}-${y}-${pad(db.seq[kind])}`;
}

/** Création d'une vente ou d'un retour/avoir (API et webhook n8n).
 *  type = 'BL' (vente, défaut) ou 'Retour' (avoir : total compté négativement) */
function createVenteRaw({ clientId, agentId, date, items, remise, note, type, createdBy }) {
  const client = clientById(clientId);
  if (!client) throw bad('Client introuvable');
  const list = (items || []).filter((it) => clean(it.designation, 200));
  if (!list.length) throw bad('Ajoutez au moins un article avec une désignation');
  for (const it of list) {
    if (!(num(it.qte) > 0)) throw bad(`Quantité invalide pour « ${clean(it.designation, 60)} »`);
    if (!(num(it.pu) >= 0)) throw bad(`Prix unitaire invalide pour « ${clean(it.designation, 60)} »`);
  }
  const typeNorm = String(type || 'BL').trim().toLowerCase().startsWith('ret') ? 'Retour' : 'BL';
  const v = {
    id: crypto.randomUUID(), numero: nextNumero(typeNorm === 'Retour' ? 'retour' : 'vente'),
    type: typeNorm,
    clientId: client.id,
    agentId: agentById(agentId)?.id || client.agentId || null,
    date: validDate(date) ? date : todayISO(),
    items: list.map((it) => ({ designation: clean(it.designation, 200), qte: r2(num(it.qte)), pu: r2(num(it.pu)) })),
    remise: r2(Math.max(0, num(remise) || 0)),
    note: clean(note, 500), total: 0,
    createdBy: createdBy || null, createdAt: nowISO(),
  };
  v.total = computeTotal(v);
  if (typeNorm === 'Retour') v.total = r2(-v.total);
  db.ventes.push(v);
  saveDb();
  postWebhook(typeNorm === 'Retour' ? 'retour:cree' : 'vente:creee', publicVente(v));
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
    date: validDate(date) ? date : todayISO(),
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

/* -- portefeuille visible : un utilisateur (non admin) rattaché à un agent ne voit
 * que les clients de cet agent et leurs ventes/paiements — filtrage côté serveur,
 * comme la règle « lecteur lié à un agent (Région) » du Suivi du recouvrement -- */
const scopeAgentId = (u) => (u && u.role !== 'admin' && u.agentId) ? u.agentId : null;
const venteInScope = (v, agId) => !agId || (clientById(v.clientId)?.agentId === agId);

/* -- ancienneté des dettes : jaune 30–59 j, orange 60–89 j, rouge ≥ 90 j (réglable) -- */
function ageDaysOf(dateISO) {
  return Math.floor((Date.now() - new Date(dateISO + 'T00:00:00Z').getTime()) / 86400000);
}
function ageClassOf(days) {
  if (days == null || days < 0) return '';
  if (days >= CFG.ageRedDays) return 'a3';
  if (days >= CFG.ageOrangeDays) return 'a2';
  if (days >= CFG.ageYellowDays) return 'a1';
  return '';
}

function caOfMonth(mk, agId = null) {
  return r2(sum(db.ventes.filter((v) => monthKey(v.date) === mk && venteInScope(v, agId)), (v) => v.total));
}
function encaisseOfMonth(mk, agId = null) {
  return r2(sum(db.paiements.filter((p) => monthKey(p.date) === mk && venteInScope({ clientId: p.clientId }, agId)), (p) => p.montant));
}

function dashboardStats(agId = null) {
  const labels = lastMonths(12);
  const mk = monthKey(todayISO());
  const ventesAll = db.ventes.filter((v) => venteInScope(v, agId));
  const clientsAll = db.clients.filter((c) => !agId || c.agentId === agId);
  const ventesAvecDette = ventesAll.filter((v) => debtOf(v) > 0.009);
  const caTotal = r2(sum(ventesAll, (v) => v.total));
  const encaisseTotal = r2(sum(db.paiements.filter((p) => venteInScope({ clientId: p.clientId }, agId)), (p) => p.montant));
  const dettesTotal = r2(sum(ventesAll, (v) => debtOf(v)));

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
    const ventes = ventesAll.filter((v) => v.agentId === a.id);
    return {
      agent: a.nom,
      ca: r2(sum(ventes, (v) => v.total)),
      encaisse: r2(sum(ventes, (v) => paidOf(v.id) + creditsOn(v.id, v.clientId))),
      dette: r2(sum(ventes, (v) => debtOf(v))),
    };
  }).filter((x) => x.ca !== 0 || x.dette !== 0).sort((a, b) => b.dette - a.dette);

  const topClientsDette = clientsAll.map((c) => ({ nom: c.nom, code: c.code, dette: publicClient(c).dette }))
    .filter((c) => c.dette > 0.009).sort((a, b) => b.dette - a.dette).slice(0, 5);

  return {
    kpis: {
      caTotal, encaisseTotal, dettesTotal,
      tauxRecouvrement: caTotal > 0 ? r2((encaisseTotal / caTotal) * 100) : 0,
      nbClients: clientsAll.length,
      nbClientsAvecDette: new Set(ventesAvecDette.map((v) => v.clientId)).size,
      nbVentes: ventesAll.length,
      caMois: caOfMonth(mk, agId), encaisseMois: encaisseOfMonth(mk, agId),
      panierMoyen: ventesAll.length ? r2(caTotal / ventesAll.length) : 0,
      retoursTotal: r2(sum(ventesAll.filter(isRetour), (v) => Math.abs(v.total))),
      impayesCritiques: ventesAvecDette.filter((v) => ageDaysOf(v.date) >= CFG.ageRedDays).length,
    },
    serie: { labels, ca: labels.map((x) => caOfMonth(x, agId)), encaissements: labels.map((x) => encaisseOfMonth(x, agId)) },
    vieillessement,
    dettesParAgent,
    topClientsDette,
    derniersVentes: ventesAll.slice(-6).reverse().map(publicVente),
    derniersPaiements: db.paiements.filter((p) => venteInScope({ clientId: p.clientId }, agId)).slice(-6).reverse().map((p) => ({
      ...p, clientNom: clientName(p.clientId), venteNumero: venteById(p.venteId)?.numero || '—',
    })),
  };
}

function agentStats(agId = null) {
  const rows = db.agents.map((a) => {
    const ventes = db.ventes.filter((v) => v.agentId === a.id && venteInScope(v, agId));
    const bls = ventes.filter((v) => !isRetour(v));
    const ca = r2(sum(ventes, (v) => v.total));
    const encaisse = r2(sum(bls, (v) => paidOf(v.id) + creditsOn(v.id, v.clientId)));
    const dette = r2(sum(bls, (v) => debtOf(v)));
    return {
      id: a.id, nom: a.nom, telephone: a.telephone || '', email: a.email || '',
      actif: a.actif !== false,
      nbClients: db.clients.filter((c) => c.agentId === a.id && (!agId || c.agentId === agId)).length,
      nbVentes: bls.length,
      retours: r2(sum(ventes.filter(isRetour), (v) => Math.abs(v.total))),
      ca, encaisse, dette,
      tauxRecouvrement: ca > 0 ? r2((encaisse / ca) * 100) : 0,
      panierMoyen: bls.length ? r2(ca / bls.length) : 0,
    };
  }).filter((r) => r.nbVentes > 0 || r.nbClients > 0 || r.ca !== 0).sort((a, b) => b.ca - a.ca);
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

/* -- Suivi mensuel & trimestres (règle du « Suivi du recouvrement ») :
 * CA net = BL du mois + retours du mois ; Reste = part non payée des BL du mois ;
 * Encaissé = CA net − Reste ; Taux = Encaissé ÷ CA net ; % dette = Reste ÷ CA net -- */
function monthlyStats(agId, from, to) {
  const ventes = db.ventes.filter((v) => venteInScope(v, agId));
  const mois = {};
  const moisOf = (mk) => mois[mk] || (mois[mk] = { bl: 0, retours: 0, reste: 0, nb: 0, encaisseRecu: 0 });
  for (const v of ventes) {
    const r = moisOf(monthKey(v.date));
    if (isRetour(v)) r.retours = r2(r.retours + Math.abs(v.total));
    else { r.bl = r2(r.bl + v.total); r.nb++; r.reste = r2(r.reste + debtOf(v)); }
  }
  for (const p of db.paiements.filter((p) => venteInScope({ clientId: p.clientId }, agId))) {
    moisOf(monthKey(p.date)).encaisseRecu = r2(moisOf(monthKey(p.date)).encaisseRecu + p.montant);
  }
  const keys = Object.keys(mois).sort().filter((mk) => (!from || mk >= String(from).slice(0, 7)) && (!to || mk <= String(to).slice(0, 7)));
  const rows = keys.map((mk) => {
    const r = mois[mk];
    const caNet = r2(r.bl - r.retours);
    const reste = r2(r.reste);
    const encaisse = r2(caNet - reste);
    return {
      mois: mk, label: monthLabel(mk),
      bl: r2(r.bl), retours: r2(r.retours), caNet,
      encaisseRecu: r2(r.encaisseRecu), reste, encaisse,
      taux: Math.abs(caNet) > 0.005 ? r2((encaisse / caNet) * 100) : null,
      dettePct: Math.abs(caNet) > 0.005 ? r2((reste / caNet) * 100) : null,
      nbVentes: r.nb,
    };
  });
  const tmap = {};
  for (const row of rows) {
    const q = row.mois.slice(0, 4) + '-T' + (Math.floor((Number(row.mois.slice(5, 7)) - 1) / 3) + 1);
    const t = tmap[q] || (tmap[q] = { bl: 0, retours: 0, caNet: 0, encaisse: 0, reste: 0, nb: 0, encaisseRecu: 0 });
    t.bl = r2(t.bl + row.bl); t.retours = r2(t.retours + row.retours); t.caNet = r2(t.caNet + row.caNet);
    t.encaisse = r2(t.encaisse + row.encaisse); t.reste = r2(t.reste + row.reste);
    t.encaisseRecu = r2(t.encaisseRecu + row.encaisseRecu); t.nb += row.nbVentes;
  }
  const trimestres = Object.keys(tmap).sort().map((q) => {
    const t = tmap[q];
    return {
      trimestre: q, label: 'T' + q.slice(6) + ' ' + q.slice(0, 4),
      bl: t.bl, retours: t.retours, caNet: t.caNet, encaisse: t.encaisse, encaisseRecu: t.encaisseRecu, reste: t.reste,
      taux: Math.abs(t.caNet) > 0.005 ? r2((t.encaisse / t.caNet) * 100) : null,
      dettePct: Math.abs(t.caNet) > 0.005 ? r2((t.reste / t.caNet) * 100) : null,
      nbVentes: t.nb,
    };
  });
  const parAgent = db.agents.filter((a) => a.actif !== false).map((a) => {
    const va = ventes.filter((v) => v.agentId === a.id);
    const cols = {};
    for (const mk of keys) {
      const vs = va.filter((v) => monthKey(v.date) === mk);
      const bl = r2(sum(vs.filter((v) => !isRetour(v)), (v) => v.total));
      const ret = r2(sum(vs.filter(isRetour), (v) => Math.abs(v.total)));
      cols[mk] = { bl, retours: ret, caNet: r2(bl - ret), reste: r2(sum(vs.filter((v) => !isRetour(v)), (v) => debtOf(v))) };
    }
    const blT = r2(sum(va.filter((v) => !isRetour(v)), (v) => v.total));
    const retT = r2(sum(va.filter(isRetour), (v) => Math.abs(v.total)));
    return {
      id: a.id, agent: a.nom, mois: cols,
      total: { bl: blT, retours: retT, caNet: r2(blT - retT), reste: r2(sum(va.filter((v) => !isRetour(v)), (v) => debtOf(v))) },
    };
  }).filter((a) => Object.keys(a.mois).some((mk) => Math.abs(a.mois[mk].caNet) > 0.009 || Math.abs(a.mois[mk].reste) > 0.009) || Math.abs(a.total.caNet) > 0.009);
  return { mensuel: rows, trimestres, parAgent, from: from || null, to: to || null, scope: agId };
}

/* -- Impayés (factures ouvertes) avec ancienneté et couleurs 30/60/90 -- */
function impayesList(agId, f = {}) {
  let rows = db.ventes.filter((v) => !isRetour(v) && debtOf(v) > 0.009 && venteInScope(v, agId))
    .map((v) => {
      const c = clientById(v.clientId);
      const agentEff = c?.agentId || v.agentId || null;
      const age = ageDaysOf(v.date);
      return {
        id: v.id, numero: v.numero, date: v.date, clientId: v.clientId,
        clientNom: c?.nom || '—', clientCode: c?.code || '',
        agentId: agentEff, agentNom: agentName(agentEff),
        total: v.total, paye: paidOf(v.id), credits: creditsOn(v.id, v.clientId), dette: debtOf(v),
        age, ageClass: ageClassOf(age),
      };
    });
  if (f.agentId) rows = rows.filter((r) => r.agentId === f.agentId);
  if (f.ageMin != null && f.ageMin !== '' && Number(f.ageMin) > 0) rows = rows.filter((r) => r.age >= Number(f.ageMin));
  if (f.from) rows = rows.filter((r) => r.date >= f.from);
  if (f.to) rows = rows.filter((r) => r.date <= f.to);
  if (f.q) { const s = String(f.q).toLowerCase(); rows = rows.filter((r) => `${r.clientNom} ${r.clientCode} ${r.numero}`.toLowerCase().includes(s)); }
  rows.sort((a, b) => b.age - a.age || b.dette - a.dette);
  const byClient = {};
  for (const r of rows) {
    const c = byClient[r.clientId] || (byClient[r.clientId] = { clientId: r.clientId, clientNom: r.clientNom, clientCode: r.clientCode, agentId: r.agentId, agentNom: r.agentNom, dette: 0, nb: 0, ageMax: 0, ageClass: '' });
    c.dette = r2(c.dette + r.dette); c.nb++;
    if (r.age > c.ageMax) { c.ageMax = r.age; c.ageClass = r.ageClass; }
  }
  const parClient = Object.values(byClient).sort((a, b) => b.dette - a.dette);
  return {
    total: r2(sum(rows, (r) => r.dette)), nb: rows.length,
    vieillessement: [
      { label: `0–${CFG.ageYellowDays - 1} j`, sum: r2(sum(rows.filter((r) => r.age < CFG.ageYellowDays), (r) => r.dette)) },
      { label: `${CFG.ageYellowDays}–${CFG.ageOrangeDays - 1} j`, sum: r2(sum(rows.filter((r) => r.age >= CFG.ageYellowDays && r.age < CFG.ageOrangeDays), (r) => r.dette)) },
      { label: `${CFG.ageOrangeDays}–${CFG.ageRedDays - 1} j`, sum: r2(sum(rows.filter((r) => r.age >= CFG.ageOrangeDays && r.age < CFG.ageRedDays), (r) => r.dette)) },
      { label: `≥ ${CFG.ageRedDays} j`, sum: r2(sum(rows.filter((r) => r.age >= CFG.ageRedDays), (r) => r.dette)) },
    ],
    parClient, factures: rows, scope: agId,
  };
}

/* -- « Habituellement en espèces » : clients payant en espèces au moins
 * CASH_MIN_PAYMENTS fois ET actuellement en retard (dette > 0) -- */
const isCashMode = (m) => /^esp/.test(String(m || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim());
function especesList(agId, f = {}) {
  let rows = [];
  for (const c of db.clients.filter((c) => !agId || c.agentId === agId)) {
    const cash = db.paiements.filter((p) => p.clientId === c.id && isCashMode(p.mode) && p.montant > 0);
    if (cash.length < CFG.cashMinPayments) continue;
    const bls = db.ventes.filter((v) => v.clientId === c.id && !isRetour(v) && debtOf(v) > 0.009);
    const dette = r2(sum(bls, (v) => debtOf(v)));
    if (dette <= 0.009) continue;
    const ageMax = Math.max(0, ...bls.map((v) => ageDaysOf(v.date)));
    rows.push({
      clientId: c.id, nom: c.nom, code: c.code, telephone: c.telephone || '',
      agentId: c.agentId, agentNom: agentName(c.agentId),
      nbPaiementsEspeces: cash.length, totalEspeces: r2(sum(cash, (p) => p.montant)),
      dernierPaiement: cash.map((p) => p.date).sort().pop() || null,
      dette, nbImpayes: bls.length, ageMax, ageClass: ageClassOf(ageMax),
    });
  }
  if (f.agentId) rows = rows.filter((r) => r.agentId === f.agentId);
  if (f.q) { const s = String(f.q).toLowerCase(); rows = rows.filter((r) => `${r.nom} ${r.code} ${r.telephone}`.toLowerCase().includes(s)); }
  rows.sort((a, b) => b.dette - a.dette);
  return { seuil: CFG.cashMinPayments, total: r2(sum(rows, (r) => r.dette)), nb: rows.length, clients: rows, scope: agId };
}

/* -- Anomalies : contrôles de qualité des données + retards critiques -- */
function anomaliesList(agId) {
  const out = [];
  const push = (type, severite, message, ref = '') => out.push({ type, severite, message, ref });
  const ventesScope = db.ventes.filter((v) => venteInScope(v, agId));
  const clientsScope = db.clients.filter((c) => !agId || c.agentId === agId);
  const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^0-9a-z]+/g, '');
  // 1. clients en doublon (noms normalisés identiques)
  const seen = {};
  for (const c of clientsScope) { const k = norm(c.nom); if (k) (seen[k] || (seen[k] = [])).push(c); }
  for (const k of Object.keys(seen)) if (seen[k].length > 1)
    push('doublon', 'moyenne', `Nom de client en doublon : ${seen[k].map((c) => `${c.nom} (${c.code})`).join(' ↔ ')}`, seen[k].map((c) => c.id).join(','));
  // 2. clients sans agent rattaché
  for (const c of clientsScope.filter((c) => !c.agentId))
    push('sans_agent', 'faible', `Client sans agent commercial : ${c.nom} (${c.code})`, c.id);
  // 3. remise supérieure au montant brut
  for (const v of ventesScope.filter((v) => !isRetour(v))) {
    const brut = sum(v.items || [], (it) => num(it.qte) * num(it.pu));
    if (num(v.remise) > brut + 0.009) push('remise', 'moyenne', `Remise supérieure au montant brut sur ${v.numero} (${clientName(v.clientId)}) : remise ${v.remise} > brut ${r2(brut)}`, v.id);
  }
  // 4. documents datés dans le futur
  for (const v of ventesScope.filter((v) => v.date > todayISO()))
    push('date_future', 'faible', `Document daté dans le futur : ${v.numero} (${v.date})`, v.id);
  // 5. factures surpayées / paiements orphelins
  for (const v of ventesScope.filter((v) => !isRetour(v))) {
    if (paidOf(v.id) > v.total + 0.01) push('surpaiement', 'haute', `Facture ${v.numero} (${clientName(v.clientId)}) surpayée : payé ${paidOf(v.id)} > total ${v.total}`, v.id);
  }
  for (const p of db.paiements) {
    if (!venteById(p.venteId)) push('paiement_orphelin', 'haute', `Paiement ${p.numero} rattaché à une facture introuvable`, p.id);
  }
  // 6. retours supérieurs aux achats du client
  const byC = {};
  for (const v of ventesScope) {
    const b = byC[v.clientId] || (byC[v.clientId] = { bl: 0, ret: 0 });
    if (isRetour(v)) b.ret = r2(b.ret + Math.abs(v.total)); else b.bl = r2(b.bl + v.total);
  }
  for (const [cid, b] of Object.entries(byC))
    if (b.ret > b.bl + 0.009) push('retour_excessif', 'moyenne', `Retours supérieurs aux achats pour ${clientName(cid)} : retours ${b.ret} > achats ${b.bl}`, cid);
  // 7. retards critiques (impayés ≥ AGE_RED_DAYS)
  for (const v of ventesScope.filter((v) => !isRetour(v) && debtOf(v) > 0.009 && ageDaysOf(v.date) >= CFG.ageRedDays))
    push('retard_critique', 'haute', `Facture ${v.numero} impayée depuis ≥ ${CFG.ageRedDays} jours (${clientName(v.clientId)} — dette ${debtOf(v)})`, v.id);
  const order = { haute: 0, moyenne: 1, faible: 2 };
  out.sort((a, b) => order[a.severite] - order[b.severite]);
  return { nb: out.length, anomalies: out, seuilRetard: CFG.ageRedDays, scope: agId };
}

function businessSummary() {
  const d = dashboardStats();
  const imp = impayesList(null);
  const esp = especesList(null);
  const cur = CFG.currency;
  const f = (n) => `${n.toLocaleString('fr-FR')} ${cur}`;
  const top = d.topClientsDette.map((c) => `- ${c.nom} : dette ${f(c.dette)}`).join('\n') || '- aucun';
  const agents = d.dettesParAgent.map((a) => `- ${a.agent} : CA ${f(a.ca)}, encaissé ${f(a.encaisse)}, dette ${f(a.dette)}`).join('\n') || '- aucun';
  const age = d.vieillessement.map((b) => `${b.label}: ${f(b.sum)}`).join(' | ');
  return [
    `Date du jour : ${todayISO()}. Devise : ${cur}.`,
    `Indicateurs globaux — CA total (net des retours) : ${f(d.kpis.caTotal)} ; encaissé : ${f(d.kpis.encaisseTotal)} ; dettes restantes : ${f(d.kpis.dettesTotal)} ; taux de recouvrement : ${d.kpis.tauxRecouvrement} %. Retours (avoirs) : ${f(d.kpis.retoursTotal)}.`,
    `Mois courant (${monthLabel(monthKey(todayISO()))}) — CA : ${f(d.kpis.caMois)} ; encaissé : ${f(d.kpis.encaisseMois)}.`,
    `Clients : ${d.kpis.nbClients} au total, ${d.kpis.nbClientsAvecDette} avec une dette. Factures : ${d.kpis.nbVentes}. Panier moyen : ${f(d.kpis.panierMoyen)}.`,
    `Vieillessement des dettes — ${age}. Factures impayées depuis au moins ${CFG.ageRedDays} jours : ${d.kpis.impayesCritiques}.`,
    `Impayés détaillés : ${imp.nb} facture(s) pour ${f(imp.total)} — top retard : ${imp.parClient.slice(0, 3).map((c) => `${c.clientNom} (${f(c.dette)}, ${c.ageMax} j)`).join(' ; ') || 'aucun'}.`,
    `Clients « habituellement en espèces » et en retard (≥ ${esp.seuil} paiements espèces) : ${esp.nb} pour ${f(esp.total)}.`,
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
const AI_SYSTEM = `Tu es l'assistant de gestion de ${CFG.appName}, une application qui gère les clients, les ventes (factures BL), les retours (avoirs), les paiements et les dettes d'une entreprise commerciale.
Réponds toujours en français, de façon claire, concise et professionnelle.
Tu peux : analyser le chiffre d'affaires et les encaissements, expliquer les dettes restantes et leur ancienneté (30/60/90 jours), repérer les clients « habituellement en espèces » en retard, comparer les agents commerciaux, conseiller des actions de recouvrement et aider l'utilisateur à utiliser l'application.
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
function ensureAdmin() {
  if (db.users.some((u) => u.role === 'admin')) return;
  const { salt, hash } = hashPassword(CFG.adminPassword);
  db.users.push({
    id: crypto.randomUUID(), username: CFG.adminUsername.toLowerCase(), name: CFG.adminName,
    role: 'admin', actif: true, agentId: null, salt, hash, createdAt: nowISO(),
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
  // Quelques retours (avoirs) de démonstration : crédits répartis FIFO sur les BL anciens
  const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1, 2)}-${pad(d.getDate(), 2)}`;
  for (const c of [db.clients[0], db.clients[1], db.clients[4]].filter(Boolean)) {
    const d = new Date(today.getTime() - Math.floor(5 + rand() * 20) * 86400000);
    const v = {
      id: crypto.randomUUID(), numero: nextNumero('retour'), type: 'Retour',
      clientId: c.id, agentId: c.agentId, date: iso(d),
      items: [{ designation: 'Retour marchandise non conforme', qte: 1, pu: r2(3000 + rand() * 9000) }],
      remise: 0, note: 'Avoir de démonstration', total: 0, createdAt: nowISO(),
    };
    v.total = r2(-computeTotal(v));
    db.ventes.push(v);
  }
  db.users.push({
    id: crypto.randomUUID(), username: 'vendeur', name: 'Compte Démo (vendeur)',
    role: 'user', actif: true, agentId: null, ...hashPassword('vendeur123'), createdAt: nowISO(),
  });
  saveDb();
  logAct('système', 'Données de démonstration créées', `${db.agents.length} agents, ${db.clients.length} clients, ${db.ventes.length} ventes/retours, ${db.paiements.length} paiements`);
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

function publicUser(u) {
  return {
    id: u.id, username: u.username, name: u.name, role: u.role, actif: u.actif !== false,
    agentId: u.agentId || null, agentNom: u.agentId ? agentName(u.agentId) : null, createdAt: u.createdAt,
  };
}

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
    logAct(u.name || u.username, 'Connexion', `IP ${ip} · rôle ${u.role}`);
    return send(res, 200, { token: issueToken(u), user: publicUser(u) });
  }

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
      const role = b.role === 'admin' ? 'admin' : 'user';
      // Rattachement à un agent (portefeuille) : réservé au rôle « user »
      const agentId = role === 'user' ? (agentById(b.agentId)?.id || null) : null;
      const u = { id: crypto.randomUUID(), username, name: clean(b.name, 120) || username, role, actif: b.actif !== false, agentId, salt, hash, createdAt: nowISO() };
      db.users.push(u); saveDb();
      logAct(me.name, 'Utilisateur créé', `${username} (${role}${u.agentId ? `, agent : ${agentName(u.agentId)}` : ''})`);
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
      if (b.agentId !== undefined) target.agentId = target.role === 'admin' ? null : (agentById(b.agentId)?.id || null);
      if (clean(b.password, 200)) {
        if (clean(b.password, 200).length < 6) throw bad('Mot de passe : 6 caractères minimum');
        Object.assign(target, hashPassword(clean(b.password, 200)));
      }
      saveDb();
      logAct(me.name, 'Utilisateur modifié', `${target.username} (${target.role}${target.agentId ? `, agent : ${agentName(target.agentId)}` : ''}${target.actif ? '' : ', désactivé'})`);
      return send(res, 200, publicUser(target));
    }
    if (m === 'DELETE') {
      if (target.id === me.id) throw bad('Vous ne pouvez pas supprimer votre propre compte');
      if (target.role === 'admin' && db.users.filter((u) => u.role === 'admin').length === 1) throw bad('Impossible de supprimer le dernier administrateur');
      db.users = db.users.filter((u) => u.id !== uid);
      saveDb();
      logAct(me.name, 'Utilisateur supprimé', target.username);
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
      logAct(me.name, 'Agent créé', nom);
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
      logAct(me.name, 'Agent modifié', agent.nom);
      return send(res, 200, agent);
    }
    if (m === 'DELETE') {
      if (db.clients.some((c) => c.agentId === aid)) throw bad('Impossible de supprimer : des clients sont rattachés à cet agent');
      db.agents = db.agents.filter((a) => a.id !== aid);
      saveDb();
      logAct(me.name, 'Agent supprimé', agent.nom);
      return send(res, 200, { ok: true });
    }
  }

  /* ---- clients ---- */
  if (p === '/api/clients' || p.startsWith('/api/clients/')) {
    const agId = scopeAgentId(me);
    if (m === 'GET' && p === '/api/clients') {
      return send(res, 200, db.clients.filter((c) => !agId || c.agentId === agId)
        .map(publicClient).sort((a, b) => a.nom.localeCompare(b.nom)));
    }
    if (m === 'POST' && p === '/api/clients') {
      const b = await readBody(req);
      const nom = clean(b.nom, 160);
      if (!nom) throw bad('Le nom du client est obligatoire');
      // un utilisateur rattaché à un agent crée ses clients chez SON agent
      const agentId = agId || (agentById(b.agentId)?.id || null);
      db.seq.client += 1;
      const c = {
        id: crypto.randomUUID(),
        code: clean(b.code, 30) || `CLI-${pad(db.seq.client)}`,
        nom, telephone: clean(b.telephone, 40), email: clean(b.email, 120),
        adresse: clean(b.adresse, 300),
        agentId,
        actif: b.actif !== false, createdAt: nowISO(),
      };
      db.clients.push(c); saveDb();
      logAct(me.name, 'Client créé', `${c.nom} (${c.code})${c.agentId ? ` — agent ${agentName(c.agentId)}` : ''}`);
      postWebhook('client:cree', publicClient(c));
      return send(res, 201, publicClient(c));
    }
    const cid = p.split('/')[3];
    const client = clientById(cid);
    if (!client) throw notFound('Client introuvable');
    if (agId && client.agentId !== agId) throw forbidden('Client hors de votre portefeuille');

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
      if (b.agentId !== undefined) {
        if (agId && agentById(b.agentId)?.id !== agId) throw forbidden('Vous ne pouvez pas sortir un client de votre portefeuille');
        client.agentId = agentById(b.agentId)?.id || null;
      }
      if (b.actif !== undefined) client.actif = b.actif !== false;
      saveDb();
      logAct(me.name, 'Client modifié', `${client.nom} (${client.code})`);
      postWebhook('client:modifie', publicClient(client));
      return send(res, 200, publicClient(client));
    }
    if (m === 'DELETE') {
      requireAdmin(req);
      if (db.ventes.some((v) => v.clientId === cid)) throw bad('Impossible de supprimer : ce client a des ventes enregistrées');
      db.clients = db.clients.filter((c) => c.id !== cid);
      saveDb();
      logAct(me.name, 'Client supprimé', `${client.nom} (${client.code})`);
      return send(res, 200, { ok: true });
    }
  }

  /* ---- ventes & retours ---- */
  if (p === '/api/ventes' || p.startsWith('/api/ventes/')) {
    const agId = scopeAgentId(me);
    if (m === 'GET' && p === '/api/ventes') {
      let list = db.ventes.filter((v) => venteInScope(v, agId));
      if (q.get('clientId')) list = list.filter((v) => v.clientId === q.get('clientId'));
      if (q.get('agentId')) list = list.filter((v) => v.agentId === q.get('agentId'));
      if (q.get('mois')) list = list.filter((v) => monthKey(v.date) === q.get('mois'));
      if (q.get('type')) list = list.filter((v) => (q.get('type') === 'retour' ? isRetour(v) : !isRetour(v)));
      if (q.get('dette')) list = list.filter((v) => debtOf(v) > 0.009);
      return send(res, 200, list.sort((a, b) => (b.date + b.numero).localeCompare(a.date + a.numero)).map(publicVente));
    }
    if (m === 'POST' && p === '/api/ventes') {
      const b = await readBody(req);
      if (agId && clientById(b.clientId)?.agentId !== agId) throw forbidden('Client hors de votre portefeuille');
      const v = createVenteRaw({ clientId: b.clientId, agentId: b.agentId, date: b.date, items: b.items, remise: b.remise, note: b.note, type: b.type, createdBy: me.id });
      logAct(me.name, v.type === 'Retour' ? 'Retour créé' : 'Vente créée', `${v.numero} — ${clientName(v.clientId)} — ${v.total.toFixed(2)}`);
      return send(res, 201, publicVente(v));
    }
    const vid = p.split('/')[3];
    const vente = venteById(vid);
    if (!vente) throw notFound('Vente introuvable');
    if (agId && clientById(vente.clientId)?.agentId !== agId) throw forbidden('Document hors de votre portefeuille');
    if (m === 'GET') return send(res, 200, publicVente(vente));
    if (m === 'PUT') {
      const b = await readBody(req);
      if (b.clientId !== undefined) {
        if (!clientById(b.clientId)) throw bad('Client introuvable');
        if (agId && clientById(b.clientId)?.agentId !== agId) throw forbidden('Client hors de votre portefeuille');
        vente.clientId = b.clientId;
      }
      if (b.agentId !== undefined) vente.agentId = agentById(b.agentId)?.id || null;
      if (b.date !== undefined) {
        if (!validDate(b.date)) throw bad('Date invalide (format AAAA-MM-JJ attendu, ex. 2026-12-13)');
        vente.date = b.date;
      }
      if (b.items !== undefined) vente.items = b.items;
      if (b.remise !== undefined) vente.remise = r2(Math.max(0, num(b.remise) || 0));
      if (b.note !== undefined) vente.note = clean(b.note, 500);
      if (b.type !== undefined) vente.type = String(b.type).toLowerCase().startsWith('ret') ? 'Retour' : 'BL';
      vente.total = computeTotal(vente);
      if (vente.type === 'Retour') vente.total = r2(-vente.total);
      saveDb();
      logAct(me.name, vente.type === 'Retour' ? 'Retour modifié' : 'Vente modifiée', `${vente.numero} — ${clientName(vente.clientId)}`);
      postWebhook(vente.type === 'Retour' ? 'retour:modifie' : 'vente:modifiee', publicVente(vente));
      return send(res, 200, publicVente(vente));
    }
    if (m === 'DELETE') {
      requireAdmin(req);
      if (db.paiements.some((x) => x.venteId === vid)) throw bad('Impossible de supprimer : des paiements sont rattachés à cette vente');
      const pub = publicVente(vente);
      db.ventes = db.ventes.filter((v) => v.id !== vid);
      saveDb();
      logAct(me.name, vente.type === 'Retour' ? 'Retour supprimé' : 'Vente supprimée', `${pub.numero} — ${pub.clientNom}`);
      postWebhook(pub.type === 'Retour' ? 'retour:supprime' : 'vente:supprimee', pub);
      return send(res, 200, { ok: true });
    }
  }

  /* ---- paiements ---- */
  if (p === '/api/paiements' || p.startsWith('/api/paiements/')) {
    const agId = scopeAgentId(me);
    if (m === 'GET' && p === '/api/paiements') {
      let list = db.paiements.filter((x) => venteInScope({ clientId: x.clientId }, agId));
      if (q.get('venteId')) list = list.filter((x) => x.venteId === q.get('venteId'));
      if (q.get('clientId')) list = list.filter((x) => x.clientId === q.get('clientId'));
      if (q.get('mois')) list = list.filter((x) => monthKey(x.date) === q.get('mois'));
      if (q.get('mode')) list = list.filter((x) => x.mode === q.get('mode'));
      return send(res, 200, list.sort((a, b) => (b.date + b.numero).localeCompare(a.date + a.numero))
        .map((x) => ({ ...x, clientNom: clientName(x.clientId), venteNumero: venteById(x.venteId)?.numero || '—', agentNom: agentName(venteById(x.venteId)?.agentId) })));
    }
    if (m === 'POST' && p === '/api/paiements') {
      const b = await readBody(req);
      if (b.clientId && !b.venteId && clean(b.mode, 40).length) {
        // Encaissement global réparti FIFO sur les plus vieilles dettes du client
        if (agId && clientById(b.clientId)?.agentId !== agId) throw forbidden('Client hors de votre portefeuille');
        const r = fifoEncaissement(b.clientId, b.montant, { date: b.date, mode: b.mode, reference: b.reference, note: b.note, createdBy: me.id });
        logAct(me.name, 'Encaissement FIFO', `${clientName(b.clientId)} — ${num(b.montant).toFixed(2)} (${r.paiements.length} facture(s) soldée(s) ou réduite(s))`);
        return send(res, 201, r);
      }
      const vForScope = venteById(b.venteId);
      if (vForScope && agId && clientById(vForScope.clientId)?.agentId !== agId) throw forbidden('Client hors de votre portefeuille');
      const p = createPaiementRaw({ venteId: b.venteId, date: b.date, montant: b.montant, mode: b.mode, reference: b.reference, note: b.note, createdBy: me.id });
      logAct(me.name, 'Paiement enregistré', `${p.numero} — ${clientName(p.clientId)} — ${p.montant.toFixed(2)} (${p.mode})`);
      return send(res, 201, p);
    }
    const pid = p.split('/')[3];
    const paiement = db.paiements.find((x) => x.id === pid);
    if (!paiement) throw notFound('Paiement introuvable');
    if (agId && clientById(paiement.clientId)?.agentId !== agId) throw forbidden('Paiement hors de votre portefeuille');
    if (m === 'DELETE') {
      requireAdmin(req);
      const pub = { ...paiement, venteNumero: venteById(paiement.venteId)?.numero || '—' };
      db.paiements = db.paiements.filter((x) => x.id !== pid);
      saveDb();
      logAct(me.name, 'Paiement supprimé', `${pub.numero} — ${clientName(pub.clientId)} — ${pub.montant.toFixed(2)}`);
      postWebhook('paiement:supprime', pub);
      return send(res, 200, { ok: true });
    }
  }

  /* ---- statistiques ---- */
  const statScope = scopeAgentId(me);
  if (m === 'GET' && p === '/api/stats/dashboard') return send(res, 200, dashboardStats(statScope));
  if (m === 'GET' && p === '/api/stats/agents') return send(res, 200, agentStats(statScope));
  if (m === 'GET' && p === '/api/stats/mensuel') return send(res, 200, monthlyStats(statScope, q.get('from'), q.get('to')));
  if (m === 'GET' && p === '/api/stats/impayes') return send(res, 200, impayesList(statScope, { agentId: q.get('agentId'), ageMin: q.get('ageMin'), from: q.get('from'), to: q.get('to'), q: q.get('q') }));
  if (m === 'GET' && p === '/api/stats/especes') return send(res, 200, especesList(statScope, { agentId: q.get('agentId'), q: q.get('q') }));
  if (m === 'GET' && p === '/api/stats/anomalies') return send(res, 200, anomaliesList(statScope));

  /* ---- journal d'activité (admin) ---- */
  if (m === 'GET' && p === '/api/journal') {
    requireAdmin(req);
    const limit = Math.min(1000, Math.max(1, Number(q.get('limit')) || 300));
    return send(res, 200, db.journal.slice(-limit).reverse());
  }

  /* ---- import CSV (admin) : clients / ventes / paiements ---- */
  if (m === 'POST' && p === '/api/import') {
    requireAdmin(req);
    const b = await readBody(req);
    return send(res, 200, importCsv(b, me));
  }

  /* ---- import « publier pour tous » : les 4 tableaux collés (admin) ---- */
  if (m === 'POST' && p === '/api/import/bulk') {
    requireAdmin(req);
    const b = await readBody(req);
    return send(res, 200, importBulk(b, me, b.remplacer !== false));
  }
  if (m === 'GET' && p === '/api/import/last') {
    requireAuth(req);
    return send(res, 200, db.meta?.lastImport || null);
  }

  /* ---- registre des factures + « factures en retard » ---- */
  if (m === 'GET' && p === '/api/stats/factures') {
    return send(res, 200, facturesRetardList(scopeAgentId(me)));
  }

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

/* ---- import CSV (admin) : clients, ventes, paiements --------------------
 * Le CSV copié depuis Excel est accepté (séparateur , ou ; détecté, guillemets gérés).
 * En-têtes attendus (libellés souples, ordre libre) :
 *   clients   : nom, code, telephone, email, adresse, agent
 *   ventes    : date, client, agent, designation, qte, pu, remise, note  (1 ligne = 1 vente d'un article)
 *               — ou date, client, montant (article unique « Marchandise »)
 *   paiements : date, client, montant, mode, reference, vente (n° facultatif ; sinon encaissement FIFO)
 * Les doublons de clients (même nom normalisé ou même code) sont ignorés.   */
function parseCsv(text) {
  const t = String(text || '').replace(/^\uFEFF/, '');
  const sep = (() => {
    const first = (t.split(/\r?\n/).find((l) => l.trim()) || '');
    const tabs = (first.match(/\t/g) || []).length; // collage direct depuis Excel = tabulations
    if (tabs > 0) return '\t';
    const semi = (first.match(/;/g) || []).length, comma = (first.match(/,/g) || []).length;
    return semi > comma ? ';' : ',';
  })();
  const rows = [];
  let cur = [], field = '', inQ = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (inQ) {
      if (ch === '"') { if (t[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
      else field += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === sep) { cur.push(field); field = ''; }
    else if (ch === '\n') { cur.push(field); rows.push(cur); cur = []; field = ''; }
    else if (ch !== '\r') field += ch;
  }
  if (field !== '' || cur.length) { cur.push(field); rows.push(cur); }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
}
const normHeader = (h) => String(h || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z]/g, '');
const normClientName = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^0-9a-z]+/g, '');
// Première ligne = en-tête si ses premières cellules ne contiennent aucun chiffre
const HEADER_WORDS = ['date', 'client', 'nom', 'montant', 'solde', 'region', 'agent', 'netapayer', 'net', 'reste', 'tva', 'remise', 'bl', 'facture', 'numero', 'n'];
const isHeaderRow = (row) => row.slice(0, 3).every((c) => {
  const n = normHeader(c);
  return !n || HEADER_WORDS.some((w) => n.includes(w));
});

function importCsv({ kind, csv }, me) {
  const k = clean(kind, 20).toLowerCase();
  if (!['clients', 'ventes', 'paiements'].includes(k)) throw bad('Paramètre "kind" invalide : clients | ventes | paiements');
  const rows = parseCsv(csv);
  if (rows.length < 2) throw bad('CSV vide ou sans lignes de données (en-tête + au moins une ligne)');
  if (rows.length > 2001) throw bad('Trop de lignes : 2000 lignes de données maximum par import');
  const head = rows[0].map(normHeader);
  const col = (...names) => {
    for (const n of names) { const i = head.indexOf(normHeader(n)); if (i >= 0) return i; }
    return -1;
  };
  const out = { kind: k, lignes: rows.length - 1, creees: 0, ignorees: 0, erreurs: [] };
  const err = (ln, msg) => { out.erreurs.push(`ligne ${ln} : ${msg}`); };
  const findAgentOrCreate = (nom) => {
    const n = clean(nom, 120);
    if (!n) return null;
    let a = db.agents.find((x) => x.nom.toLowerCase() === n.toLowerCase());
    if (!a) { a = { id: crypto.randomUUID(), nom: n, telephone: '', email: '', actif: true, createdAt: nowISO() }; db.agents.push(a); }
    return a.id;
  };
  const findClient = (ref) => {
    const r = clean(ref, 160);
    if (!r) return null;
    return db.clients.find((c) => c.code.toLowerCase() === r.toLowerCase())
      || db.clients.find((c) => normClientName(c.nom) === normClientName(r)) || null;
  };

  if (k === 'clients') {
    const iNom = col('nom', 'client', 'raisonsociale');
    if (iNom < 0) throw bad('Colonne "nom" introuvable dans l\'en-tête');
    const iCode = col('code', 'codeclient'), iTel = col('telephone', 'tel'), iMail = col('email', 'mail'),
      iAdr = col('adresse'), iAg = col('agent', 'agentcommercial', 'region');
    const known = new Set(db.clients.map((c) => normClientName(c.nom)));
    const knownCodes = new Set(db.clients.filter((c) => c.code).map((c) => c.code.toLowerCase()));
    rows.slice(1).forEach((r, n) => {
      const ln = n + 2;
      const nom = clean(r[iNom], 160);
      if (!nom) return err(ln, 'nom vide');
      const code = clean(r[iCode], 30);
      if ((known.has(normClientName(nom)) || (code && knownCodes.has(code.toLowerCase())))) { out.ignorees++; return; }
      db.seq.client += 1;
      const c = {
        id: crypto.randomUUID(), code: code || `CLI-${pad(db.seq.client)}`,
        nom, telephone: clean(r[iTel], 40), email: clean(r[iMail], 120), adresse: clean(r[iAdr], 300),
        agentId: iAg >= 0 ? findAgentOrCreate(r[iAg]) : null,
        actif: true, createdAt: nowISO(),
      };
      db.clients.push(c);
      known.add(normClientName(nom)); if (c.code) knownCodes.add(c.code.toLowerCase());
      out.creees++;
    });
  }

  if (k === 'ventes') {
    const iDate = col('date'), iClient = col('client', 'nom'), iAg = col('agent', 'agentcommercial', 'region'),
      iDes = col('designation', 'article', 'produit'), iQte = col('qte', 'quantite'), iPu = col('pu', 'prix', 'prixunitaire', 'montant'),
      iRem = col('remise', 'discount'), iNote = col('note', 'observation');
    if (iDate < 0 || iClient < 0) throw bad('Colonnes "date" et "client" requises');
    rows.slice(1).forEach((r, n) => {
      const ln = n + 2;
      const date = clean(r[iDate], 10);
      if (!validDate(date)) return err(ln, `date invalide « ${date || '(vide)'} » (format AAAA-MM-JJ)`);
      const c = findClient(r[iClient]);
      if (!c) return err(ln, `client introuvable « ${clean(r[iClient], 60)} »`);
      const designation = iDes >= 0 ? clean(r[iDes], 200) : '';
      const pu = iPu >= 0 ? num(r[iPu]) : 0;
      const montantOnly = !designation && pu > 0;
      const qte = iQte >= 0 && num(r[iQte]) > 0 ? num(r[iQte]) : 1;
      try {
        const v = createVenteRaw({
          clientId: c.id, agentId: iAg >= 0 ? findAgentOrCreate(r[iAg]) : c.agentId, date,
          items: [{ designation: designation || 'Marchandise', qte, pu: montantOnly ? pu : (iPu >= 0 ? pu : 0) }],
          remise: iRem >= 0 ? num(r[iRem]) : 0, note: iNote >= 0 ? r[iNote] : '', type: 'BL', createdBy: me.id,
        });
        out.creees++;
      } catch (e) { err(ln, e.message); }
    });
  }

  if (k === 'paiements') {
    const iDate = col('date'), iClient = col('client', 'nom'), iMontant = col('montant', 'somme'),
      iMode = col('mode', 'paiement', 'modepaiement'), iRef = col('reference', 'ref'), iVente = col('vente', 'facture', 'numerofacture'), iNote = col('note');
    if (iDate < 0 || iClient < 0 || iMontant < 0) throw bad('Colonnes "date", "client" et "montant" requises');
    rows.slice(1).forEach((r, n) => {
      const ln = n + 2;
      const date = clean(r[iDate], 10);
      if (!validDate(date)) return err(ln, `date invalide « ${date || '(vide)'} » (format AAAA-MM-JJ)`);
      const m = num(r[iMontant]);
      if (!(m > 0)) return err(ln, 'montant doit être > 0');
      const c = findClient(r[iClient]);
      if (!c) return err(ln, `client introuvable « ${clean(r[iClient], 60)} »`);
      const mode = iMode >= 0 ? clean(r[iMode], 40) || 'Espèces' : 'Espèces';
      const note = iNote >= 0 ? clean(r[iNote], 300) : '';
      const ref = iRef >= 0 ? clean(r[iRef], 80) : '';
      try {
        const numeroFacture = iVente >= 0 ? clean(r[iVente], 40) : '';
        if (numeroFacture) {
          const v = db.ventes.find((x) => x.numero.toLowerCase() === numeroFacture.toLowerCase());
          if (!v) return err(ln, `facture introuvable « ${numeroFacture} »`);
          createPaiementRaw({ venteId: v.id, date, montant: m, mode, reference: ref, note, createdBy: me.id });
        } else {
          const res = fifoEncaissement(c.id, m, { date, mode, reference: ref, note, createdBy: me.id });
          if (res.nonAffecte > 0.009) err(ln, `${res.nonAffecte.toFixed(2)} non affecté (aucune dette suffisante) — paiements créés malgré tout`);
        }
        out.creees++;
      } catch (e) { err(ln, e.message); }
    });
  }

  saveDb();
  logAct(me.name, `Import ${k}`, `${out.creees} créée(s), ${out.ignorees} ignorée(s), ${out.erreurs.length} erreur(s)`);
  postWebhook('import:termine', { kind: k, ...out, erreurs: out.erreurs.slice(0, 20) });
  return out;
}

/* ---- import « publier pour tous » : les 4 tableaux du Suivi du recouvrement ----
 * Tableau 1 : Date | N° BL | Client | Net à payer | TVA | Reste à payer | Remise (%)
 *   — N° commençant par « Retour » = avoir (compté négativement)
 *   — Reste à payer < Net : un paiement « Solde initial » est créé (déjà payé avant l'import)
 * Tableau 2 : Client | Solde | Région (agent)  → crée/met à jour clients + agents
 * Tableau 3 : Date | Client | Montant          → encaissements espèces répartis FIFO
 * Tableau 4 : Date | N° Facture | Client | Montant → registre des factures (négatif = avoir)
 * Mode « publier » (défaut) : remplace ventes/paiements/factures/clients, comme l'app d'origine. */
function importBulk({ docs = '', soldes = '', cash = '', invoices = '' }, me, remplacer = true) {
  const mk = () => ({ lignes: 0, creees: 0, ignorees: 0, erreurs: [] });
  const out = { docs: mk(), soldes: mk(), cash: mk(), invoices: mk(), clientsCrees: 0, ecarts: [], remplacer: !!remplacer };
  const err = (box, ln, msg) => { box.erreurs.push(`ligne ${ln} : ${msg}`); };
  const rowsOf = (text, box) => {
    const rows = parseCsv(text);
    if (rows.length && isHeaderRow(rows[0])) rows.shift();
    box.lignes = rows.length;
    if (rows.length > 5000) throw bad('Trop de lignes dans un tableau : 5000 maximum');
    return rows;
  };
  const findOrCreateClient = (ref, box, ln) => {
    const r = clean(ref, 160);
    if (!r) { err(box, ln, 'nom de client vide'); return null; }
    let c = db.clients.find((x) => normClientName(x.nom) === normClientName(r))
      || db.clients.find((x) => x.code && x.code.toLowerCase() === r.toLowerCase());
    if (!c) {
      db.seq.client += 1;
      c = { id: crypto.randomUUID(), code: `CLI-${pad(db.seq.client)}`, nom: r, telephone: '', email: '', adresse: '', agentId: null, actif: true, createdAt: nowISO() };
      db.clients.push(c);
      out.clientsCrees++;
    }
    return c;
  };
  const findAgentOrCreate = (nom) => {
    const n = clean(nom, 120);
    if (!n) return null;
    let a = db.agents.find((x) => x.nom.toLowerCase() === n.toLowerCase());
    if (!a) { a = { id: crypto.randomUUID(), nom: n, telephone: '', email: '', actif: true, createdAt: nowISO() }; db.agents.push(a); }
    return a.id;
  };

  if (out.remplacer) {
    db.ventes = []; db.paiements = []; db.factures = []; db.clients = [];
    db.seq = { client: 0, vente: 0, paiement: 0 };
    creditCache.clear();
  }

  // ---- Tableau 2 d'abord : Soldes clients (définit le portefeuille et les agents) ----
  const sRows = rowsOf(soldes, out.soldes);
  sRows.forEach((r, n) => {
    const ln = n + 1;
    const nom = clean(r[0], 160);
    if (!nom) return err(out.soldes, ln, 'nom de client vide');
    const soldeVal = num(r[1]) || 0;
    const region = clean(r[2], 120);
    const doublon = db.clients.find((x) => normClientName(x.nom) === normClientName(nom));
    if (doublon && !out.remplacer) { out.soldes.ignorees++; return; }
    let c = doublon;
    if (!c) {
      db.seq.client += 1;
      c = { id: crypto.randomUUID(), code: `CLI-${pad(db.seq.client)}`, nom, telephone: '', email: '', adresse: '', agentId: null, actif: true, createdAt: nowISO() };
      db.clients.push(c);
      out.clientsCrees++;
    }
    if (region) c.agentId = findAgentOrCreate(region);
    c.soldeColle = r2(soldeVal); // mémorisé pour le rapport d'écart
    out.soldes.creees++;
  });

  // ---- Tableau 1 : BL et Retours ----
  const dRows = rowsOf(docs, out.docs);
  dRows.forEach((r, n) => {
    const ln = n + 1;
    const date = clean(r[0], 10);
    if (!validDate(date)) return err(out.docs, ln, `date invalide « ${date || '(vide)'} » (format AAAA-MM-JJ)`);
    const c = findOrCreateClient(r[2], out.docs, ln);
    if (!c) return;
    const net = num(r[3]);
    if (!(net > 0)) return err(out.docs, ln, `net à payer invalide « ${clean(r[3], 20) || '(vide)'} »`);
    const numero = clean(r[1], 40);
    const isRet = /^ret/i.test(numero); // « Retour… » = avoir, toujours négatif
    const resteRaw = clean(r[5], 20);
    const reste = resteRaw === '' ? null : num(resteRaw);
    const remisePct = num(r[6]) || 0;
    if (!out.remplacer && numero && db.ventes.some((v) => v.numero.toLowerCase() === numero.toLowerCase())) { out.docs.ignorees++; return; }
    const v = {
      id: crypto.randomUUID(),
      numero: numero || nextNumero(isRet ? 'retour' : 'vente'),
      type: isRet ? 'Retour' : 'BL',
      clientId: c.id, agentId: c.agentId, date,
      items: [{ designation: isRet ? 'Retour / avoir' : 'Marchandise', qte: 1, pu: isRet ? r2(-net) : r2(net) }],
      remise: 0,
      note: [remisePct ? `Remise ${remisePct} %` : '', 'Importé (collage des tableaux)'].filter(Boolean).join(' · '),
      total: isRet ? r2(-net) : r2(net),
      createdBy: me.id || null, createdAt: nowISO(),
    };
    db.ventes.push(v);
    out.docs.creees++;
    // « Reste à payer » connu : ce qui a déjà été payé avant l'import devient un paiement initial
    if (!isRet && reste != null && Number.isFinite(reste) && reste >= 0 && reste < net - 0.009) {
      db.paiements.push({
        id: crypto.randomUUID(), numero: nextNumero('paiement'),
        venteId: v.id, clientId: c.id, date,
        montant: r2(net - reste), mode: 'Solde initial', reference: 'Import',
        note: 'Déjà payé avant l\'import (net à payer − reste à payer)',
        createdBy: me.id || null, createdAt: nowISO(),
      });
    }
  });

  // ---- Tableau 3 : Paiements espèces (encaissement FIFO) ----
  const cRows = rowsOf(cash, out.cash);
  cRows.forEach((r, n) => {
    const ln = n + 1;
    const date = clean(r[0], 10);
    if (!validDate(date)) return err(out.cash, ln, `date invalide « ${date || '(vide)'} »`);
    const c = findOrCreateClient(r[1], out.cash, ln);
    if (!c) return;
    const m = num(r[2]);
    if (!(m > 0)) return err(out.cash, ln, `montant invalide « ${clean(r[2], 20) || '(vide)'} »`);
    try {
      const res = fifoEncaissement(c.id, m, { date, mode: 'Espèces', reference: 'Import espèces', note: 'Paiement espèces importé', createdBy: me.id || null });
      if (res.nonAffecte > 0.009) err(out.cash, ln, `${res.nonAffecte.toFixed(2)} non affecté (dette insuffisante) — paiements créés malgré tout`);
      out.cash.creees++;
    } catch (e) { err(out.cash, ln, e.message); }
  });

  // ---- Tableau 4 : Factures (registre ; montant négatif = avoir) ----
  const iRows = rowsOf(invoices, out.invoices);
  iRows.forEach((r, n) => {
    const ln = n + 1;
    const date = clean(r[0], 10);
    if (!validDate(date)) return err(out.invoices, ln, `date invalide « ${date || '(vide)'} »`);
    const numero = clean(r[1], 40);
    if (!numero) return err(out.invoices, ln, 'n° de facture vide');
    const c = findOrCreateClient(r[2], out.invoices, ln);
    if (!c) return;
    const m = num(r[3]);
    if (!Number.isFinite(m) || m === 0) return err(out.invoices, ln, `montant invalide « ${clean(r[3], 20) || '(vide)'} »`);
    if (db.factures.some((f) => f.numero.toLowerCase() === numero.toLowerCase())) { out.invoices.ignorees++; return; }
    db.factures.push({ id: crypto.randomUUID(), numero, date, clientId: c.id, montant: r2(m), createdAt: nowISO() });
    out.invoices.creees++;
  });

  // ---- Rapport d'écart : solde collé (tableau 2) vs dette recalculée ----
  for (const c of db.clients) {
    if (c.soldeColle == null) { delete c.soldeColle; continue; }
    const dette = publicClient(c).dette;
    if (Math.abs(dette - c.soldeColle) > 0.01) {
      out.ecarts.push({ client: c.nom, code: c.code, soldeColle: c.soldeColle, detteCalculee: dette });
    }
    delete c.soldeColle;
  }

  db.meta = { ...(db.meta || {}), lastImport: {
    ts: nowISO(), by: me.name || me.username || 'admin', remplacer: out.remplacer,
    counts: { clients: out.clientsCrees, docs: out.docs.creees, paiements: out.cash.creees, factures: out.invoices.creees },
  } };
  saveDb();
  logAct(me.name, out.remplacer ? 'Publication des données (remplacement)' : 'Import des données (ajout)',
    `${out.docs.creees} BL/retours, ${out.cash.creees} paiements espèces, ${out.invoices.creees} factures, ${out.clientsCrees} nouveaux clients`);
  postWebhook('import:termine', { kind: 'bulk', ...out, erreurs: [...out.docs.erreurs, ...out.cash.erreurs, ...out.invoices.erreurs].slice(0, 20) });
  return out;
}

/* ---- « Factures en retard » : clients en retard ayant un registre de factures ----
 * Part factures = min(total factures du client, reste dû) ; Part espèces = reste − part factures. */
function facturesRetardList(agId) {
  const imp = impayesList(agId);
  const fByClient = {};
  for (const f of db.factures) {
    const c = clientById(f.clientId);
    if (!c || (agId && c.agentId !== agId)) continue;
    fByClient[f.clientId] = r2((fByClient[f.clientId] || 0) + f.montant);
  }
  const clients = imp.parClient.filter((c) => Math.abs(fByClient[c.clientId] || 0) > 0.009).map((c) => {
    const tf = fByClient[c.clientId] || 0;
    const partF = r2(Math.min(Math.max(tf, 0), c.dette));
    return { ...c, totalFactures: tf, partFactures: partF, partEspeces: r2(c.dette - partF) };
  });
  const registre = db.factures
    .filter((f) => { const c = clientById(f.clientId); return c && (!agId || c.agentId === agId); })
    .sort((a, b) => (b.date + b.numero).localeCompare(a.date + a.numero))
    .map((f) => ({ ...f, clientNom: clientName(f.clientId), agentNom: agentName(clientById(f.clientId)?.agentId), avoir: f.montant < 0 }));
  return {
    nb: clients.length,
    totalDette: r2(sum(clients, (c) => c.dette)),
    totalPartFactures: r2(sum(clients, (c) => c.partFactures)),
    totalPartEspeces: r2(sum(clients, (c) => c.partEspeces)),
    totalRegistre: r2(sum(registre, (f) => f.montant)),
    clients, registre, scope: agId,
  };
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
        .map((v) => ({ numero: v.numero, date: v.date, clientId: v.clientId, clientNom: clientName(v.clientId), agentNom: agentName(v.agentId), total: v.total, paye: paidOf(v.id), credits: creditsOn(v.id, v.clientId), dette: debtOf(v), age: ageDaysOf(v.date), ageClass: ageClassOf(ageDaysOf(v.date)) }))
        .sort((a, b) => b.dette - a.dette);
      return done({ total: r2(sum(dettes, (d) => d.dette)), nombre: dettes.length, dettes });
    }
    case 'getImpayes':
      return done(impayesList(null, { agentId: body.agentId || null, ageMin: body.ageMin, from: body.from, to: body.to, q: body.q }));
    case 'getEspeces':
      return done(especesList(null, { agentId: body.agentId || null, q: body.q }));
    case 'getMensuel':
      return done(monthlyStats(null, body.from || null, body.to || null));
    case 'getAnomalies':
      return done(anomaliesList(null));
    case 'getFactures':
      return done(facturesRetardList(null));
    case 'getJournal': {
      const limit = Math.min(1000, Math.max(1, Number(body.limit) || 100));
      return done(db.journal.slice(-limit).reverse());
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
      logAct('n8n', 'Client créé (webhook)', `${c.nom} (${c.code})`);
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
      const v = createVenteRaw({ clientId, agentId: body.agentId, date: body.date, items: body.items, remise: body.remise, note: body.note, type: body.type });
      logAct('n8n', v.type === 'Retour' ? 'Retour créé (webhook)' : 'Vente créée (webhook)', `${v.numero} — ${clientName(v.clientId)} — ${v.total.toFixed(2)}`);
      return done(publicVente(v));
    }
    case 'createPaiement': {
      if (body.clientId && !body.venteId && !body.numero) {
        const r = fifoEncaissement(body.clientId, body.montant, { date: body.date, mode: body.mode, reference: body.reference, note: body.note });
        logAct('n8n', 'Encaissement FIFO (webhook)', `${clientName(body.clientId)} — ${num(body.montant).toFixed(2)}`);
        return done(r);
      }
      let venteId = body.venteId;
      if (!venteId && body.numero) {
        const v = db.ventes.find((x) => x.numero === clean(body.numero, 40));
        if (!v) throw notFound('Facture introuvable (numero)');
        venteId = v.id;
      }
      const p = createPaiementRaw({ venteId, date: body.date, montant: body.montant, mode: body.mode, reference: body.reference, note: body.note });
      logAct('n8n', 'Paiement enregistré (webhook)', `${p.numero} — ${clientName(p.clientId)} — ${p.montant.toFixed(2)}`);
      return done(p);
    }
    case 'importClients': {
      const r = importCsv({ kind: 'clients', csv: body.csv }, { name: 'n8n', id: null });
      return done(r);
    }
    default:
      throw bad(`Action inconnue « ${action || '(vide)'} ». Actions : ping, getStats, getAgents, getClients, getClient, getVentes, getDettes, getImpayes, getEspeces, getMensuel, getAnomalies, getFactures, getJournal, createClient, createVente, createPaiement, importClients.`);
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
if (CFG.seedDemo) seedDemo();

server.listen(CFG.port, CFG.host, () => {
  log(`${CFG.appName} v${CFG.version} démarré → http://${CFG.host === '0.0.0.0' ? 'localhost' : CFG.host}:${CFG.port}`);
  log(`Données : ${CFG.dataDir} | IA : ${CFG.aiMode} | n8n sortant : ${outboundHooks().length} webhook(s) | n8n entrant : ${CFG.n8nInboundToken ? 'actif' : 'désactivé'}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { log('Arrêt…'); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1500); });
}
