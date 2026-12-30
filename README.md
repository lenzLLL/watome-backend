# Watome API

Backend TypeScript avec Express 5, Prisma et PostgreSQL. L’API gère les comptes, les rôles par chantier et les opérations de construction. L’authentification Google et téléphone est assurée par Firebase Auth; l’API vérifie le Firebase ID token reçu dans `Authorization: Bearer <token>`.

## Démarrage local

1. Installez Node.js 22 ou plus récent et Docker Desktop.
2. Copiez `.env.example` vers `.env`, puis renseignez `FIREBASE_PROJECT_ID` avec l’identifiant du projet Firebase utilisé par l’application.
3. Démarrez PostgreSQL avec `docker compose up -d postgres`.
4. Installez et préparez l’API :

   ```powershell
   npm ci
   npm run prisma:generate
   npm run prisma:deploy
   npm run dev
   ```

L’API écoute sur `http://localhost:4000`. `GET /health` vérifie le processus; `GET /ready` vérifie la connexion PostgreSQL.

Firebase Auth doit avoir Google et Phone activés. Le client envoie son ID token Firebase; l’API valide sa signature avec les clés publiques Firebase, vérifie l’audience et l’émetteur, puis lie l’UID à un utilisateur Watome. Elle accepte un e-mail déclaré vérifié par Firebase ou le numéro de téléphone vérifié par Firebase. Aucun mot de passe Firebase ni secret de compte de service n’est stocké ici.

## Routes

Les routes métier sont sous `/api/v1`.

- `POST /auth/session`, `GET /auth/me`, `POST /auth/logout`
- `GET /projects`, `POST /projects`, `GET/PATCH /projects/:projectId`
- `GET /projects/:projectId/dashboard`, `/members`, `/activity`
- `/tasks`, `/expenses`, `/transfers`, `/orders`, `/stages`, `/reports`, `/stock` sous un chantier
- Les décisions de dépense, réception d’argent, réception de commande, validation de plan et progression d’étape ont leurs routes dédiées dans `src/modules/projects/router.ts`.

Rôles chantier : `OWNER`, `ADMIN`, `PROJECT_MANAGER`, `SITE_MANAGER`, `ACCOUNTANT`, `EXPERT`, `WORKER`, `TENANT`. Chaque route vérifie l’appartenance active et les rôles autorisés côté serveur. Les changements principaux créent un événement dans le journal d’activité.

## Configuration

`DATABASE_URL`, `FIREBASE_PROJECT_ID`, `PORT` et `APP_ORIGIN` sont définis dans `.env.example`. N’utilisez pas les identifiants PostgreSQL de développement ni les secrets locaux en production. Configurez une base gérée, une origine d’application précise et le projet Firebase de production.

La migration initiale se trouve dans `prisma/migrations`. Appliquez les migrations avec `npm run prisma:deploy` avant de démarrer une nouvelle version.