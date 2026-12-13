# GestiPro — Gestion des clients, ventes et dettes

Application professionnelle **100 % Node.js sans dépendance** (aucun `npm install` nécessaire) :

- 👥 **Clients** : fiches complètes, historique d'achats, paiements, dette calculée automatiquement.
- 🧾 **Ventes / factures & retours** : numérotation automatique (`FAC-2026-0001`, retours `RET-2026-0001`), articles multiples, remise, statut payée / partielle / impayée, **retours (avoirs)** comptés négativement.
- 💰 **Paiements** : encaissements par facture (Espèces, Mobile Money, Virement, Chèque, Carte), référence, reçu numéroté (`REC-2026-0001`), dette recalculée en temps réel.
- 📊 **Dashboard** : KPI, graphiques CA vs encaissements sur 12 mois, dettes par agent, vieillessement des dettes (0–30 / 31–60 / 61–90 / +90 jours), top clients endettés.
- 📈 **Suivi mensuel & trimestres** *(v1.1.0)* : BL, retours, CA net, encaissé calculé et reçu, reste dû, taux de recouvrement et % dette — par mois, par trimestre et par agent (filtre « du … au … »).
- 🎯 **Recouvrement** *(v1.1.0)* : liste des **impayés avec ancienneté colorée** (jaune 30–59 j, orange 60–89 j, rouge ≥ 90 j), clients **« habituellement en espèces » en retard**, détection d'**anomalies** (doublons, surpaiements, retours excessifs, retards critiques…).
- 📜 **Journal d'activité** *(v1.1.0)* : toutes les opérations tracées (connexions, créations, modifications, suppressions, imports, actions n8n) avec export Excel.
- 📥 **Import CSV** *(v1.1.0)* : collez ou chargez vos tableaux Excel (clients, ventes, paiements) — doublons ignorés, encaissements FIFO automatiques.
- 📋 **Écran Données « publier pour tous »** *(v1.1.1)* : les **4 tableaux du Suivi du recouvrement** côte à côte — Tableau 1 BL et Retours, Tableau 2 Soldes clients (Région = agent), Tableau 3 Paiements espèces, Tableau 4 Factures — collés depuis Excel (tabulation, « , » ou « ; ») ou chargés en fichier, puis **« Enregistrer et publier pour tous »** remplace les données pour tout le monde, avec ligne « Dernière publication » et rapport d'écarts (solde collé vs dette recalculée).
- 🧾 **Factures en retard** *(v1.1.1)* : onglet Recouvrement — clients en retard figurant au registre des factures (tableau 4), répartition **Part factures** = min(total factures, reste dû) et **Part espèces** = reste − part factures.
- 🏆 **Agents commerciaux** : CA, encaissements, dettes, taux de recouvrement, panier moyen, classement comparatif.
- 🔐 **Rôles** : `admin` (tout) et `user` (saisie sans suppression) — un utilisateur peut être **rattaché à un agent** pour ne voir que son portefeuille *(v1.1.0)*.
- 🔗 **n8n** : webhooks **sortants** (l'app notifie vos workflows) + webhook **entrant** (n8n pilote l'app).
- 🤖 **Assistant IA** intégré : **DeepSeek `deepseek/deepseek-v4.1-flash` via OpenRouter** par défaut, ou tout endpoint compatible OpenAI / agent **n8n** ; compatible avec les modèles utilisés par **LibreChat**.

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

#### Dépannage : build bloqué sur « load metadata for node:20-alpine » (Coolify, VPS)

Si le build échoue avant toute compilation avec `failed to fetch anonymous token … dial tcp [2a06:…]:443: connect: network is unreachable`, le **serveur essaie Docker Hub en IPv6 sans route IPv6** — le projet est bon, c'est le réseau de la machine hôte. Sur le serveur (SSH) :

```bash
# 1) Diagnostic : l'IPv4 doit répondre, l'IPv6 échoue
curl -4 -sS -o /dev/null -w 'IPv4: %{http_code}\n' https://auth.docker.io/token
curl -6 -sS -o /dev/null -w 'IPv6: %{http_code}\n' https://auth.docker.io/token

# 2) Si l'IPv4 répond : désactiver IPv6 (sans effet si le serveur n'y est pas joignable) puis redémarrer Docker
sysctl -w net.ipv6.conf.all.disable_ipv6=1
sysctl -w net.ipv6.conf.default.disable_ipv6=1
printf 'net.ipv6.conf.all.disable_ipv6 = 1\nnet.ipv6.conf.default.disable_ipv6 = 1\n' >> /etc/sysctl.conf
systemctl restart docker

# 3) Variante/alternative : miroirs de registre (utile si Docker Hub est lent ou bloqué)
cat > /etc/docker/daemon.json <<'EOF'
{ "registry-mirrors": ["https://docker.m.daocloud.io", "https://docker.1ms.run"] }
EOF
systemctl restart docker

# 4) Vérifier puis relancer le déploiement depuis Coolify
docker pull node:20-alpine
```

> Si le serveur est joignable en IPv6 (SSH via IPv6), ne le désactivez pas : réparez la route IPv6 ou utilisez uniquement les miroirs (étape 3). Le miroir n'est jamais « gravé » dans le `Dockerfile` — `FROM node:20-alpine` reste inchangé.

#### Dépannage 2 : le clone échoue — « Could not resolve host: github.com » (Coolify)

Si le déploiement échoue avant le build avec `The deployment helper container … cannot connect to the Git host` et `fatal: unable to access 'https://github.com/…': Could not resolve host: github.com (DNS server returned general failure)`, les **conteneurs Docker n'ont plus de résolveur DNS joignable** — typique après la désactivation d'IPv6 quand les serveurs DNS du serveur (`/etc/resolv.conf`) étaient des adresses IPv6. Sur le serveur (SSH) :

```bash
# 1) Le serveur lui-même résout-il github.com ?
getent hosts github.com || echo 'DNS hôte KO'

# 2) Forcer des résolveurs IPv4 sur l'hôte (l'ancien resolv.conf est sauvegardé)
cp /etc/resolv.conf /etc/resolv.conf.bak
printf 'nameserver 8.8.8.8\nnameserver 1.1.1.1\n' > /etc/resolv.conf
getent hosts github.com   # doit maintenant afficher une adresse

# 3) Donner ces résolveurs aux conteneurs (le conteneur d'aide Coolify les utilise pour le git clone)
cat > /etc/docker/daemon.json <<'EOF'
{
  "dns": ["8.8.8.8", "1.1.1.1"],
  "registry-mirrors": ["https://docker.m.daocloud.io", "https://docker.1ms.run"]
}
EOF
systemctl restart docker

# 4) Vérification : DNS dans un conteneur + pull de l'image de base, puis « Redeploy » dans Coolify
docker run --rm node:20-alpine sh -c 'wget -q -O /dev/null https://github.com && echo DNS-CONTENEUR-OK' || docker pull node:20-alpine
```

> Si le fournisseur bloque le port 53 vers 8.8.8.8/1.1.1.1, remplacez-les par les **adresses IPv4** des résolveurs du fournisseur (visibles dans `/etc/resolv.conf.bak`, ou `resolvectl status`). Si le serveur utilisait systemd-resolved : `resolvectl dns $(ip route get 1.1.1.1 | awk '{print $5; exit}') 8.8.8.8 1.1.1.1` au lieu de l'étape 2.

### Premier accès

| Compte | Identifiant | Mot de passe | Rôle |
|---|---|---|---|
| Administrateur | `ADMIN_USERNAME` (défaut `admin`) | `ADMIN_PASSWORD` (défaut `admin123`) | admin |
| Démo (si `SEED_DEMO=true`) | `vendeur` | `vendeur123` | user |

> ⚠️ **En production** : changez impérativement `ADMIN_PASSWORD` et définissez un `APP_SECRET` long et aléatoire :
> `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`

### Données de démonstration

Mettez `SEED_DEMO=true` au premier lancement pour pré-remplir 4 agents, 8 clients, ~45 ventes et des paiements sur 8 mois (idéal pour tester les graphiques). Repassez à `false` ensuite ; les données de démo restent présentes tant que `data/db.json` n'est pas vidé.

### Publication des 4 tableaux — écran « Données (collage Excel) » *(v1.1.1, admin)*

Reprenant l'esprit du « Suivi du recouvrement » : 4 zones de collage côte à côte + un bouton **« Enregistrer et publier pour tous »**.

| Tableau | Colonnes dans l'ordre | Traitement |
|---|---|---|
| **1 : BL et Retours** | Date \| N° BL \| Client \| Net à payer \| TVA \| Reste à payer \| Remise (%) | N° commençant par « Retour » = avoir négatif ; « Reste à payer » < net → paiement « Solde initial » (déjà payé), la dette du BL = reste collé |
| **2 : Soldes clients** | Client \| Solde \| Région (agent) | Crée/actualise les clients ; la Région devient l'agent (portefeuille des utilisateurs rattachés) ; le solde collé sert de contrôle |
| **3 : Paiements espèces** | Date \| Client \| Montant | Encaissements « Espèces » répartis FIFO sur les dettes les plus anciennes |
| **4 : Factures** | Date \| N° Facture \| Client \| Montant | Registre des factures (montant négatif = avoir) → onglet « Factures en retard » |

- Collage direct depuis Excel (tabulations) ou fichier CSV/TSV — séparateur détecté, en-tête facultative (ignorée si aucune cellule numérique).
- Case **« Remplacer toutes les données »** cochée (défaut) : ventes, paiements, factures et clients sont reconstruits à partir des tableaux — comme « publier pour tous » dans l'app d'origine. Décochée = ajout avec dédoublonnage par N°.
- Après publication : rapport d'écarts « Solde collé vs dette recalculée » + erreurs ligne par ligne ; l'événement `import:termine` est envoyé à n8n ; l'action est inscrite au journal.
- Même traitement pilotable par n8n : `POST /api/import/bulk` (`{docs, soldes, cash, invoices, remplacer}`) ou `importClients`.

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
| `AI_API_URL` / `AI_API_KEY` / `AI_MODEL` | OpenRouter / `deepseek/deepseek-v4.1-flash` | Endpoint `/chat/completions`, clé, modèle. Le `.env` livré pointe vers **OpenRouter** (`https://openrouter.ai/api/v1`) avec **DeepSeek** ; collez votre clé `sk-or-v1-…` dans `AI_API_KEY`. |
| `N8N_AI_WEBHOOK_URL` | vide | Si `AI_MODE=n8n` : webhook qui reçoit `{message, history, context}` et répond `{"output": "…"}`. |
| `AI_INCLUDE_CONTEXT` | `true` | Injecte CA/dettes/agents dans le contexte de l'assistant. |
| `LIBRECHAT_URL` | vide | Bouton « Ouvrir LibreChat » dans l'interface. |
| `CASH_MIN_PAYMENTS` *(v1.1.0)* | `3` | Nombre de paiements « Espèces » à partir duquel un client est « habituellement en espèces ». |
| `JOURNAL_MAX` *(v1.1.0)* | `1000` | Lignes conservées dans le journal d'activité. |
| `AGE_YELLOW_DAYS` / `AGE_ORANGE_DAYS` / `AGE_RED_DAYS` *(v1.1.0)* | `30` / `60` / `90` | Seuils d'ancienneté des dettes (jaune / orange / rouge). |

---

## 4. Intégration n8n

### 4.1 Webhooks sortants (l'app → n8n)

À chaque événement, l'application POST un JSON :

```json
{ "event": "vente:creee", "data": { "...la vente...": "avec dette et statut" }, "ts": "2026-12-13T09:00:00.000Z", "app": "GestiPro" }
```

Événements émis : `client:cree`, `client:modifie`, `vente:creee`, `vente:modifiee`, `vente:supprimee`, `retour:cree`, `retour:modifie`, `retour:supprime`, `paiement:enregistre`, `paiement:supprime`, `dette:soldee`, `import:termine`.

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
| `getDettes` | — | Toutes les dettes ouvertes + total, avec ancienneté (jours) et classe 30/60/90. |
| `getImpayes` *(v1.1.0)* | `agentId`, `ageMin`, `from`, `to`, `q` | Liste des impayés + synthèse par client + vieillessement. |
| `getEspeces` *(v1.1.0)* | `agentId`, `q` | Clients « habituellement en espèces » en retard. |
| `getMensuel` *(v1.1.0)* | `from`, `to` | Suivi mensuel, trimestres et performance par agent. |
| `getAnomalies` *(v1.1.0)* | — | Contrôles de qualité des données + retards critiques. |
| `getFactures` *(v1.1.1)* | — | Registre des factures + « factures en retard » (part factures / part espèces). |
| `getJournal` *(v1.1.0)* | `limit` | Dernières entrées du journal d'activité. |
| `createClient` | `nom`, `telephone`, `email`, `adresse`, `agentId` | Crée le client. |
| `createVente` | `clientNom`/`clientCode`/`clientId`, `items:[{designation,qte,pu}]`, `remise`, `date`, `agentId`, `type` (`BL` ou `Retour`) | Crée la facture ou le retour/avoir. |
| `createPaiement` | `numero` (de facture) ou `venteId`, `montant`, `mode`, `reference`, `date` — **ou** `clientId` + `montant` | Enregistre ; si seul `clientId` est donné, répartit **automatiquement** le montant FIFO sur les plus vieilles dettes du client. |
| `importClients` *(v1.1.0)* | `csv` | Import CSV de clients (mêmes règles que l'écran Paramètres). |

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

L'assistant (bouton 🤖 en bas à droite) parle à un backend via le serveur — la clé API ne quitte jamais le serveur. **Configuration livrée** : `AI_MODE=openai` + `AI_API_URL=https://openrouter.ai/api/v1` + `AI_MODEL=deepseek/deepseek-v4.1-flash` (DeepSeek via OpenRouter) — il ne reste que `AI_API_KEY` à compléter avec votre clé `sk-or-v1-…`.

- **`AI_MODE=openai`** : `AI_API_URL` accepte tout endpoint **compatible OpenAI** — OpenRouter, OpenAI, Groq, Ollama (`http://ollama:11434/v1`), LM Studio, vLLM… Réponse attendue au format `/chat/completions`.
- **`AI_MODE=n8n`** : l'assistant devient un **agent n8n**. Le webhook reçoit `{message, history, context, ts}` (avec en-tête `x-webhook-secret`) et doit répondre `{"output": "…"}`. Dans n8n : *Webhook* → *AI Agent* (avec mémoire de session et vos outils : consultez la base, appelez `/api/hooks/n8n` pour agir) → *Respond to Webhook* renvoyant `{"output": ...}`.
- **LibreChat** : LibreChat est une interface de chat ; il n'expose pas d'API publique standard. Deux intégrations propres :
  1. **LiteLLM partagé** : pointez LibreChat **et** `AI_API_URL` vers le même LiteLLM → l'app et LibreChat utilisent les mêmes modèles.
  2. **Agent n8n** : l'assistant de l'app passe par n8n, qui peut lui-même chaîner vos modèles.
  Dans tous les cas, le bouton « Ouvrir LibreChat » (paramétré par `LIBRECHAT_URL`) est disponible dans Rapports et Paramètres, et l'IA peut recevoir automatiquement le contexte métier (CA, dettes, agents) via `AI_INCLUDE_CONTEXT`.

---

## 6. Règles de gestion

- **Total d'une vente (BL)** = Σ (quantité × prix unitaire) − remise.
- **Retour (avoir)** = même calcul mais enregistré **négativement** (`RET-…`) ; il n'est jamais payable lui-même.
- **Règle FIFO** *(v1.1.0)* : les paiements **et** les retours soldent les BL du client **du plus ancien au plus récent** (date, puis n°). Dette d'un BL = total − paiements − avoirs affectés (jamais négative).
- **Dette d'un client** = somme des dettes de ses factures BL ; un éventuel surplus d'avoirs apparaît comme « crédit disponible » sur la fiche client.
- **Suivi mensuel** *(v1.1.0)* : CA net = BL + retours du mois ; Reste dû = partie non payée des BL du mois ; Encaissé = CA net − Reste dû ; Taux = Encaissé ÷ CA net ; % dette = Reste ÷ CA net. Les trimestres recalculent les taux sur les sommes.
- **Ancienneté** *(v1.1.0)* : jours depuis la date du BL — jaune 30–59 j, orange 60–89 j, rouge ≥ 90 j (réglable via `AGE_*_DAYS`).
- **Espèces en retard** *(v1.1.0)* : client présent au moins `CASH_MIN_PAYMENTS` fois en mode « Espèces » **et** avec une dette > 0.
- Un paiement ne peut pas dépasser la dette restante de la facture (message d'erreur explicite).
- Une vente ne peut pas être supprimée si des paiements y sont rattachés ; un client ne peut pas être supprimé s'il a des ventes.
- Taux de recouvrement (agent ou global) = encaissé ÷ CA × 100.
- **Portefeuille** *(v1.1.0)* : un utilisateur (non admin) rattaché à un agent ne voit que les clients de cet agent et leurs documents — filtrage effectué **côté serveur**, y compris sur les statistiques ; il ne peut créer que chez son agent.
- **Journal** *(v1.1.0)* : chaque connexion, création, modification, suppression, import et action n8n est tracée (acteur, action, détail, horodatage).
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
| `GET/POST /api/ventes`, `GET/PUT/DELETE /api/ventes/:id` | GET/POST/PUT : auth · DELETE : admin | Ventes & retours (filtres `?clientId=&agentId=&mois=&type=bl|retour&dette=1`). |
| `GET/POST /api/paiements`, `DELETE /api/paiements/:id` | GET/POST : auth · DELETE : admin | Paiements (filtres `?venteId=&clientId=&mois=&mode=`). |
| `GET /api/stats/dashboard`, `GET /api/stats/agents` | auth | Statistiques (réservées au portefeuille pour un utilisateur rattaché à un agent). |
| `GET /api/stats/mensuel?from=&to=` *(v1.1.0)* | auth | Suivi mensuel + trimestres + performance par agent. |
| `GET /api/stats/impayes?agentId=&ageMin=&from=&to=&q=` *(v1.1.0)* | auth | Impayés avec ancienneté et synthèse par client. |
| `GET /api/stats/especes?agentId=&q=` *(v1.1.0)* | auth | Clients « habituellement en espèces » en retard. |
| `GET /api/stats/anomalies` *(v1.1.0)* | auth | Contrôles de qualité + retards critiques. |
| `GET /api/journal?limit=` *(v1.1.0)* | admin | Journal d'activité (les plus récents d'abord). |
| `POST /api/import` *(v1.1.0)* | admin | `{kind:"clients"\|"ventes"\|"paiements", csv}` → import avec rapport. |
| `POST /api/import/bulk` *(v1.1.1)* | admin | `{docs, soldes, cash, invoices, remplacer}` → publication des 4 tableaux (voir « Publication des 4 tableaux »). |
| `GET /api/import/last` *(v1.1.1)* | auth | Dernière publication (date, auteur, compteurs). |
| `GET /api/stats/factures` *(v1.1.1)* | auth | Registre des factures + factures en retard (part factures / part espèces). |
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
