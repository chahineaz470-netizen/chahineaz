# GestiPro — Gestion des clients, ventes et dettes

Application professionnelle **100 % Node.js sans dépendance** (aucun `npm install` nécessaire) :

- 👥 **Clients** : fiches complètes, historique d'achats, paiements, dette calculée automatiquement.
- 🧾 **Ventes / factures** : numérotation automatique (`FAC-2026-0001`), articles multiples, remise, statut payée / partielle / impayée.
- 💰 **Paiements** : encaissements par facture (Espèces, Mobile Money, Virement, Chèque, Carte), référence, reçu numéroté (`REC-2026-0001`), dette recalculée en temps réel.
- 📊 **Dashboard** : KPI, graphiques CA vs encaissements sur 12 mois, dettes par agent, vieillessement des dettes (0–30 / 31–60 / 61–90 / +90 jours), top clients endettés.
- 🏆 **Agents commerciaux** : CA, encaissements, dettes, taux de recouvrement, panier moyen, classement comparatif.
- 📁 **Rapports & exports** : synthèse mensuelle, état des dettes, journal des ventes, registre des paiements, performance des agents, base clients — en **PDF** (fenêtre d'impression → « Enregistrer au format PDF ») et **Excel .xlsx** (vrai classeur généré sans bibliothèque).
- 🔐 **Rôles** : `admin` (tout, y compris suppression et gestion des comptes) et `user` (ventes, clients, paiements — pas de suppression ni de gestion des comptes).
- 🔗 **n8n** : webhooks **sortants** (l'app notifie vos workflows) + webhook **entrant** (n8n pilote l'app).
- 🤖 **Assistant IA** intégré : proxy compatible OpenAI ou agent **n8n** ; compatible avec les modèles utilisés par **LibreChat**.

---

## 1. Fichiers du projet

| Fichier | Rôle |
|---|---|
| `server.mjs` | Serveur API + statistiques + webhooks n8n + proxy IA + service de l'interface. Aucune dépendance. |
| `index.html` | Application monopage complète (dashboard, CRUD, graphiques, exports, chat IA). |
| `package.json` / `package-lock.json` | Métadonnées npm (zéro dépendance — le lockfile garantit la reproductibilité). |
| `Dockerfile` | Image de production Node 20 Alpine, utilisateur non-root, healthcheck. |
| `.dockerignore` | Exclut `data/`, `.env`, `node_modules`… du contexte de build. |
| `.env.example` | Toutes les variables d'environnement commentées. |
| `.env` | **Déjà prêt à l'emploi** : secrets générés (APP_SECRET, N8N_INBOUND_TOKEN, N8N_WEBHOOK_SECRET). Ne le partagez pas. |
| `README-MODIFICATIONS.md` | Ce guide. |

---

## 2. Démarrage rapide

### Sans Docker

```bash
node server.mjs               # ou : npm start   /   npm run dev (rechargement auto)
# → http://localhost:3000
```

Le fichier `.env` inclus est **chargé automatiquement** par le serveur : rien à copier, rien à générer.
Il ne reste qu'à compléter les 2 valeurs qui dépendent de vous :
- `AI_API_KEY` — votre clé API d'assistant IA (sinon l'onglet IA renverra une erreur) ;
- `N8N_WEBHOOK_URL` — l'URL de production du webhook n8n (sinon aucun envoi d'événements, l'app fonctionne normalement).

Envie de repartir du modèle vierge ? `cp .env.example .env`.
Les variables déjà présentes dans l'environnement (Docker, systemd, shell…) restent prioritaires sur le `.env`.

Prérequis : **Node.js ≥ 18** (testé Node 20/24). Aucun `npm install` : le serveur n'utilise que des modules internes (`http`, `crypto`, `fs`).

### Avec Docker

```bash
docker build -t gestipro .
docker run -d --name gestipro -p 3000:3000 \
  -v gestipro_data:/app/data \
  --env-file .env gestipro
# → http://localhost:3000 — données persistées dans le volume gestipro_data
```

### Premier accès

| Compte | Identifiant | Mot de passe | Rôle |
|---|---|---|---|
| Administrateur | `ADMIN_USERNAME` (défaut `admin`) | `ADMIN_PASSWORD` (défaut `admin123`) | admin |
| Démo (si `SEED_DEMO=true`) | `vendeur` | `vendeur123` | user |

> ⚠️ **En production** : changez impérativement `ADMIN_PASSWORD` et définissez un `APP_SECRET` long et aléatoire :
> `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`

### Données de démonstration

Mettez `SEED_DEMO=true` au premier lancement pour pré-remplir 4 agents, 8 clients, ~45 ventes et des paiements sur 8 mois (idéal pour tester les graphiques). Repassez à `false` ensuite ; les données de démo restent présentes tant que `data/db.json` n'est pas vidé.

---

## 3. Variables d'environnement

| Variable | Défaut | Description |
|---|---|---|
| `PORT` / `HOST` | `3000` / `0.0.0.0` | Écoute du serveur. |
| `APP_NAME` | `GestiPro` | Nom affiché dans l'interface. |
| `APP_CURRENCY` | `EUR` | Devise (`XOF`, `XAF`, `USD`, `MAD`…). L'utilisateur peut aussi la changer dans Paramètres. |
| `CORS_ORIGIN` | `*` | Origine autorisée pour les appels navigateur. |
| `APP_SECRET` | générée | **Clé de signature des sessions.** Obligatoire en prod ; sinon une clé aléatoire est créée dans `data/.secret.key`. |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` / `ADMIN_NAME` | `admin`/`admin123` | Compte administrateur créé au premier démarrage. |
| `SESSION_HOURS` | `12` | Durée de vie d'une session. |
| `DATA_DIR` | `./data` | Dossier de persistance (`db.json`, `db.json.bak`, `.secret.key`). |
| `SEED_DEMO` | `false` | Pré-remplit des données de démonstration. |
| `N8N_WEBHOOK_URL` | vide | URL générique : reçoit **tous** les événements (JSON `{event, data, ts}`). |
| `N8N_WEBHOOK_URL_VENTE` / `_PAIEMENT` / `_CLIENT` | vide | URLs par type d'événement. |
| `N8N_WEBHOOK_SECRET` | vide | Secret envoyé dans l'en-tête `x-webhook-secret` (à vérifier dans n8n). |
| `N8N_INBOUND_TOKEN` | vide | Active `/api/hooks/n8n` ; jeton exigé dans `x-webhook-token`. |
| `N8N_BASE_URL` | vide | Bouton « Ouvrir n8n » dans l'interface. |
| `AI_MODE` | `openai` | `openai` = endpoint compatible OpenAI ; `n8n` = agent n8n. |
| `AI_API_URL` / `AI_API_KEY` / `AI_MODEL` | OpenAI | Endpoint `/chat/completions`, clé, modèle. |
| `N8N_AI_WEBHOOK_URL` | vide | Si `AI_MODE=n8n` : webhook qui reçoit `{message, history, context}` et répond `{"output": "…"}`. |
| `AI_INCLUDE_CONTEXT` | `true` | Injecte CA/dettes/agents dans le contexte de l'assistant. |
| `LIBRECHAT_URL` | vide | Bouton « Ouvrir LibreChat » dans l'interface. |

---

## 4. Intégration n8n

### 4.1 Webhooks sortants (l'app → n8n)

À chaque événement, l'application POST un JSON :

```json
{ "event": "vente:creee", "data": { "...la vente...": "avec dette et statut" }, "ts": "2026-12-13T09:00:00.000Z", "app": "GestiPro" }
```

Événements émis : `client:cree`, `client:modifie`, `vente:creee`, `vente:modifiee`, `vente:supprimee`, `paiement:enregistre`, `paiement:supprime`, `dette:soldee`.

**Workflow n8n minimal** : nœud *Webhook* (méthode POST, chemin `/gestipro`) → nœuds *Switch* sur `{{ $json.body.event }}` → vos actions (Slack, WhatsApp, e-mail, base de données…).
Conseil : vérifiez `$json.body["x-webhook-secret"]` (header) si `N8N_WEBHOOK_SECRET` est défini. Copiez l'**URL de production** du webhook dans `N8N_WEBHOOK_URL` (ou une des URLs par événement), redémarrez l'app, puis testez depuis **Rapports → Tester les webhooks n8n** (admin).

### 4.2 Webhook entrant (n8n → l'app) — `/api/hooks/n8n`

POST avec en-tête `x-webhook-token: <N8N_INBOUND_TOKEN>` et un corps :

| `action` | Paramètres | Effet |
|---|---|---|
| `ping` | — | Test de connexion. |
| `getStats` | — | KPI dashboard + séries 12 mois. |
| `getAgents` | — | Performance détaillée des agents. |
| `getClients` | `detteSeulement: true` | Clients avec totaux et dettes. |
| `getClient` | `code`, `nom` ou `id` | Fiche + historique complet. |
| `getVentes` | `mois`, `agentId`, `dettesSeulement`… | Factures filtrées. |
| `getDettes` | — | Toutes les dettes ouvertes + total. |
| `createClient` | `nom`, `telephone`, `email`, `adresse`, `agentId` | Crée le client. |
| `createVente` | `clientNom`/`clientCode`/`clientId`, `items:[{designation,qte,pu}]`, `remise`, `date`, `agentId` | Crée la facture. |
| `createPaiement` | `numero` (de facture) ou `venteId`, `montant`, `mode`, `reference`, `date` — **ou** `clientId` + `montant` | Enregistre ; si seul `clientId` est donné, répartit **automatiquement** le montant FIFO sur les plus vieilles dettes du client. |

Exemple curl :

```bash
curl -X POST http://localhost:3000/api/hooks/n8n \
  -H "content-type: application/json" -H "x-webhook-token: MON_JETON" \
  -d '{"action":"createPaiement","clientNom":"Éts Diallo & Fils","montant":25000,"mode":"Mobile Money","reference":"OM-123456"}'
```

Réponses : `{ "ok": true, "action": "...", "data": { ... } }` ou `{ "error": "..." }`.

**Cas d'usage typiques** : un assistant WhatsApp (via n8n) enregistre un encaissement à la voix ; un cron n8n envoie chaque matin la liste des dettes de plus de 60 jours ; chaque facture créée déclenche un e-mail au client.

---

## 5. Assistant IA et LibreChat

L'assistant (bouton 🤖 en bas à droite) parle à un backend via le serveur — la clé API ne quitte jamais le serveur :

- **`AI_MODE=openai`** : `AI_API_URL` accepte tout endpoint **compatible OpenAI** — OpenAI, OpenRouter, Groq, Ollama (`http://ollama:11434/v1`), LM Studio, vLLM… Réponse attendue au format `/chat/completions`.
- **`AI_MODE=n8n`** : l'assistant devient un **agent n8n**. Le webhook reçoit `{message, history, context, ts}` (avec en-tête `x-webhook-secret`) et doit répondre `{"output": "…"}`. Dans n8n : *Webhook* → *AI Agent* (avec mémoire de session et vos outils : consultez la base, appelez `/api/hooks/n8n` pour agir) → *Respond to Webhook* renvoyant `{"output": ...}`.
- **LibreChat** : LibreChat est une interface de chat ; il n'expose pas d'API publique standard. Deux intégrations propres :
  1. **LiteLLM partagé** : pointez LibreChat **et** `AI_API_URL` vers le même LiteLLM → l'app et LibreChat utilisent les mêmes modèles.
  2. **Agent n8n** : l'assistant de l'app passe par n8n, qui peut lui-même chaîner vos modèles.
  Dans tous les cas, le bouton « Ouvrir LibreChat » (paramétré par `LIBRECHAT_URL`) est disponible dans Rapports et Paramètres, et l'IA peut recevoir automatiquement le contexte métier (CA, dettes, agents) via `AI_INCLUDE_CONTEXT`.

---

## 6. Règles de gestion

- **Total d'une vente** = Σ (quantité × prix unitaire) − remise.
- **Dette d'une vente** = total − Σ paiements liés (jamais négative).
- **Dette d'un client** = somme des dettes de ses factures.
- Un paiement ne peut pas dépasser la dette restante de la facture (message d'erreur explicite).
- Une vente ne peut pas être supprimée si des paiements y sont rattachés ; un client ne peut pas être supprimé s'il a des ventes.
- Taux de recouvrement (agent ou global) = encaissé ÷ CA × 100.
- Vieillessement d'une dette = jours écoulés depuis la date de la facture.
- Modifications déstructurantes (suppressions, comptes) réservées au rôle `admin` ; connexions limitées à 8 essais / 15 min / IP.

---

## 7. Guide de modification

**Personnaliser l'image de marque** : nom via `APP_NAME` ; couleurs et logo dans `index.html` (variables `:root` du bloc `<style>`, logo « G » dans `.brand .logo` et `.login-card .logo`).

**Ajouter un champ client** (ex. : ville) :
1. `server.mjs` → `createClient` et le `PUT /api/clients/:id` : ajouter `ville: clean(b.ville, 100)`.
2. `index.html` → `openClientModal` : ajouter la `.field` ; → `viewClients` : ajouter la colonne ; → `exportClientsExcel` : ajouter la colonne.

**Ajouter un mode de paiement** : tableau `PAY_MODES` dans `index.html` (aucune validation côté serveur, c'est une chaîne libre).

**Ajouter un événement webhook** : dans la route concernée de `server.mjs`, appelez `postWebhook('mon:event', donnees)` ; ajoutez l'URL `N8N_WEBHOOK_URL_*` correspondante dans `outboundHooks()` si besoin d'une URL dédiée.

**Changer la numérotation** : fonction `nextNumero()` dans `server.mjs` (préfixes `FAC`/`REC`, longueur `pad(4)`).

**Modifier le délai/graphique du dashboard** : `viewDashboard` et `chartGroupedBars` dans `index.html` ; la période est `lastMonths(12)` côté serveur (`dashboardStats`).

**Sauvegarde / restauration** : tout est dans `data/db.json`. Sauvegardez ce fichier (ou le volume Docker `gestipro_data`) ; pour restaurer, arrêtez, remplacez le fichier, redémarrez. Une copie `db.json.bak` de sécurité est maintenue avant chaque écriture.

**Changer de port** : `PORT=8080 node server.mjs` (Docker : `-p 8080:3000`, le port interne reste 3000).

---

## 8. Référence API (pour vos scripts / n8n)

Authentification : `POST /api/login` → jeton, puis en-tête `Authorization: Bearer <token>`.

| Méthode & chemin | Rôle | Description |
|---|---|---|
| `GET /api/health`, `GET /api/config` | public | État / configuration publique. |
| `POST /api/login` | public | Connexion (jeton signé HMAC, 12 h par défaut). |
| `GET /api/me` | auth | Utilisateur courant. |
| `GET/POST /api/users`, `PUT/DELETE /api/users/:id` | admin | Gestion des comptes. |
| `GET/POST /api/agents`, `PUT/DELETE /api/agents/:id` | GET : auth · CUD : admin | Agents commerciaux. |
| `GET/POST /api/clients`, `GET/PUT/DELETE /api/clients/:id` | GET/POST/PUT : auth · DELETE : admin | Clients (avec `totalAchats`, `totalPaye`, `dette`). |
| `GET /api/clients/:id/historique` | auth | Fiche + ventes + paiements du client. |
| `GET/POST /api/ventes`, `GET/PUT/DELETE /api/ventes/:id` | GET/POST/PUT : auth · DELETE : admin | Ventes (filtres `?clientId=&agentId=&mois=`). |
| `GET/POST /api/paiements`, `DELETE /api/paiements/:id` | GET/POST : auth · DELETE : admin | Paiements (filtres `?venteId=&clientId=&mois=`). |
| `GET /api/stats/dashboard`, `GET /api/stats/agents` | auth | Statistiques. |
| `POST /api/ai/chat` | auth | `{messages, includeContext}` → `{answer}`. |
| `POST /api/hooks/n8n` | `x-webhook-token` | Actions pilotées par n8n (table §4.2). |
| `POST /api/n8n/test` | admin | Test des webhooks sortants. |

---

## 9. Dépannage

| Symptôme | Solution |
|---|---|
| `401` en boucle | Session expirée → reconnectez-vous ; vérifiez `SESSION_HOURS`. |
| « Assistant IA non configuré » | Renseignez `AI_API_URL` + `AI_API_KEY`, ou `N8N_AI_WEBHOOK_URL` si `AI_MODE=n8n`, puis redémarrez. |
| Test webhook n8n en échec | Utilisez l'**URL de production** du nœud Webhook (pas l'URL de test), activez le workflow, vérifiez le secret. |
| Données perdues après `docker rm` | Monte le volume : `-v gestipro_data:/app/data`. |
| Oubli du mot de passe admin | Supprimez `data/db.json` (⚠ perte des données) **ou** éditez-le et retirez l'objet admin — il sera recréé avec `ADMIN_PASSWORD` au redémarrage. |
| Port occupé | `PORT=3001 node server.mjs`. |
---

## 10. Coolify, comptes et LibreChat (mise à jour)

### Variables d'environnement (Coolify → Environment Variables → Developer view)
```env
ADMIN_USERNAME=admin
ADMIN_PASSWORD=A_CHANGER
USER_USERNAME=vendeur1
USER_PASSWORD=A_CHANGER
USER_NAME=Vendeur 1
APP_SECRET=A_GENERER
N8N_INBOUND_TOKEN=A_GENERER
N8N_WEBHOOK_SECRET=A_GENERER
N8N_WEBHOOK_URL=
PUBLIC_URL=http://VOTRE-ADRESSE
APP_CURRENCY=DZD
SEED_DEMO=false
```
Générer un secret : `openssl rand -hex 32`. Ajoutez un volume persistant sur `/app/data`.

`ADMIN_PASSWORD` ne sert qu'à la création du premier administrateur : ensuite, changez le mot de passe dans l'application. Le compte `USER_USERNAME` est créé au démarrage s'il n'existe pas.

### LibreChat (accès aux données)
1. Dans `librechat.yaml`, ajoutez puis redémarrez :
```yaml
actions:
  allowedDomains:
    - 'http://VOTRE-ADRESSE'
```
2. Créez un agent → **Actions** → collez le contenu de `http://VOTRE-ADRESSE/api/openapi.json`.
3. Authentification : clé API, en-tête personnalisé `x-webhook-token`, valeur `N8N_INBOUND_TOKEN`.

Ce jeton permet de lire toutes les données et de créer ventes et paiements : réservez cet agent aux administrateurs.
