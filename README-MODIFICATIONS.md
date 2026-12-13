# Gestion clients, ventes et dettes

## Variables d'environnement (fichier `.env`, à ne jamais publier)
```env
ADMIN_EMAIL=admin@example.com
ADMIN_PASSWORD=CHANGEZ_MOI_admin
# Premier agent (facultatif)
USER_EMAIL=agent@example.com
USER_PASSWORD=CHANGEZ_MOI_agent
USER_NAME=Agent 1
# Secrets : générer chacun avec  openssl rand -hex 32
SESSION_SECRET=
API_KEY=
N8N_WEBHOOK_SECRET=
# URL du nœud Webhook n8n (vide = désactivé)
N8N_WEBHOOK_URL=http://n8n:5678/webhook/gestion
# Adresse de l'application vue par LibreChat
PUBLIC_URL=http://gestion:3000
SOCIETE=Ma Société
DEVISE=DA
TZ=Africa/Algiers
# true uniquement derrière HTTPS
COOKIE_SECURE=false
```
`ADMIN_PASSWORD` est réappliqué à chaque démarrage. Le mot de passe du premier agent n'est appliqué qu'à sa création.

## Lancement
Remplacez `RESEAU` par le réseau Docker de n8n et LibreChat (`docker network ls`).
```bash
docker build -t gestion .
docker run -d --name gestion --restart unless-stopped --env-file .env \
  --network RESEAU -p 3000:3000 -v gestion_data:/app/data gestion
```
Ouvrez http://localhost:3000. La base SQLite persiste dans le volume `gestion_data`.

## n8n
- **Événements reçus** : créez un nœud Webhook (POST, chemin `gestion`). Événements : `client.cree`, `vente.creee`, `paiement.enregistre`. Vérifiez l'en-tête `x-webhook-secret`.
- **Lecture** : nœud HTTP Request avec l'en-tête `X-API-Key`, sur `http://gestion:3000/api/stats`, `/api/dettes` ou `/api/data`.

## LibreChat
1. Dans `librechat.yaml`, autorisez l'application, puis redémarrez LibreChat :
```yaml
actions:
  allowedDomains:
    - 'http://gestion:3000'
```
2. Créez un agent, puis **Actions > Ajouter** et collez le contenu de `http://localhost:3000/openapi.json`.
3. Authentification : clé API, en-tête personnalisé `X-API-Key`, valeur `API_KEY`.

La clé API a les droits administrateur (toutes les données, ajout de paiements, suppressions). Ne partagez cet agent LibreChat qu'avec des administrateurs.

## Rôles
- **Admin** : toutes les données, utilisateurs, suppressions.
- **Agent** : uniquement ses clients et ses ventes.

## Exports
- Excel : bouton « Exporter en Excel » (le mois filtre les feuilles Ventes et Paiements).
- PDF : bouton « Exporter en PDF », puis « Enregistrer au format PDF ».

## Sauvegarde
```bash
docker stop gestion
docker cp gestion:/app/data ./sauvegarde
docker start gestion
```
