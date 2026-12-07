# Build & Deployment

## Lokale Dev-Umgebung (App + Supabase)

Die App und der lokale Supabase-Stack laufen als **ein** Docker-Compose-Projekt
(`kartslalom`): [`docker/docker-compose.dev.yml`](../docker/docker-compose.dev.yml)
bindet per `include` den self-hosted Supabase-Stack aus
[`docker/supabase/docker-compose.yml`](../docker/supabase/docker-compose.yml)
ein (Postgres, Auth, PostgREST, Realtime, Storage, Studio, Kong, Supavisor,
Mailpit) und startet zusaetzlich den Vite-Dev-Container.

```bash
docker compose --profile dev -f docker/docker-compose.dev.yml up -d   # alles starten (App + Supabase, inkl. Mailpit)
docker compose --profile dev -f docker/docker-compose.dev.yml down    # alles stoppen (Daten bleiben erhalten)
cd docker/supabase && sh reset.sh                        # nur Supabase: Daten loeschen, Schema neu anlegen
```

> `--profile dev` aktiviert den Mailpit-Mailcatcher (siehe
> [`docker/supabase/docker-compose.yml`](../docker/supabase/docker-compose.yml)).
> Ohne dieses Flag startet Mailpit nicht — genau das nutzt die Produktion
> (`docker/docker-compose.yml`, siehe unten) aus: sie bindet denselben
> Supabase-Stack ein, aber ohne `dev`-Profil und mit echtem SMTP statt Mailpit.

- **App (Vite Dev-Server):** http://localhost:5174
- **Studio (Dashboard):** http://localhost:8000 (Login siehe
  `DASHBOARD_USERNAME` / `DASHBOARD_PASSWORD` in `docker/supabase/.env`)
- **API/Kong:** http://localhost:8000
- **Postgres (via Supavisor):** `localhost:54322`
- **Mailpit (Magic-Link-Mails abfangen):** http://localhost:8025

`docker/supabase/.env` enthaelt generierte Secrets fuer die lokale
Entwicklung (gitignored, wird ueber `include: ... env_file:` eingebunden).
`docker/supabase/.env.example` zeigt die Vorlage von Supabase.
`ENABLE_EMAIL_AUTOCONFIRM=true` und `SMTP_HOST=mailpit` sind fuer lokale
Entwicklung vorkonfiguriert — Magic-Link-Mails landen in Mailpit statt an
eine echte Adresse.

Das App-Schema kommt aus [`supabase/migrations/`](../supabase/migrations/): beim
ersten Start fuehrt [`docker/supabase/migrate.sh`](../docker/supabase/migrate.sh)
alle Migrationen automatisch aus und vermerkt sie in `public._applied_migrations`.
Das passiert nur bei **leerem** Datenverzeichnis (`docker/supabase/volumes/db/data/`) —
fuer neue Migrationen auf einem bestehenden Stack `sh docker/supabase/apply-migrations.sh`
ausfuehren (ueberspringt bereits vermerkte Dateien), oder mit `sh reset.sh`
(Daten weg) komplett neu anlegen.

`.env.local` im Projekt-Root verweist die App auf die lokale Instanz (Browser
greift direkt auf den per Kong veroeffentlichten Port zu, daher `localhost`
statt Servicename):

```
VITE_SUPABASE_URL=http://localhost:8000
VITE_SUPABASE_ANON_KEY=<ANON_KEY aus docker/supabase/.env>
```

## Entwicklung

```bash
npm run dev          # Vite-Dev-Server mit HMR (lokal, ohne Docker)
npm run type-check   # tsc --noEmit
```

Für eine containerisierte Dev-Umgebung mit Hot-Module-Replacement
(startet App **und** lokales Supabase, s. o.):

```bash
docker compose --profile dev -f docker/docker-compose.dev.yml up
```

Siehe [`docker/Dockerfile.dev`](../docker/Dockerfile.dev) /
[`docker/docker-compose.dev.yml`](../docker/docker-compose.dev.yml)
(Bind-Mount des Projektverzeichnisses, `CHOKIDAR_USEPOLLING` für
zuverlässiges File-Watching in Containern; `context: ..` zeigt auf das
Projekt-Wurzelverzeichnis, da die Compose-/Docker-Dateien in `docker/` liegen).

> **Hinweis zu `.dockerignore`:** Die Datei liegt bewusst im
> Projekt-Wurzelverzeichnis (`.dockerignore`, nicht in `docker/`) — Docker
> sucht sie ausschließlich im Build-Context-Root. Da `context: ..` auf das
> Projekt-Wurzelverzeichnis zeigt, muss `.dockerignore` dort liegen, damit
> z. B. `node_modules` beim Build nicht mit übertragen wird.

## Produktions-Build

```bash
npm run build        # tsc --noEmit && vite build
npm run preview      # lokale Vorschau des Builds
```

`npm run build` führt zunächst die TypeScript-Typprüfung aus und bricht bei
Typfehlern ab, bevor `vite build` den eigentlichen Produktions-Bundle erzeugt.

## Produktions-Deployment (self-hosted, ohne Supabase Cloud)

Produktion läuft auf dem **gleichen self-hosted Supabase-Stack** wie die
lokale Entwicklung (`docker/supabase/docker-compose.yml`), nur ohne
Dev-Profil (kein Mailpit) und mit echten Secrets/SMTP. Es gibt **keine**
Abhängigkeit mehr von Supabase Cloud.

> **Extern zu konfigurieren (nicht Teil dieses Repos):** Der Docker-Host
> liegt hinter Cloudflare Zero Trust (`cloudflared`-Tunnel) und einem
> vorhandenen nginx-Reverse-Proxy, die Subdomains trennen — beide laufen
> **selbst containerisiert**, in einem eigenen Compose-Projekt auf demselben
> Host. TLS-Terminierung und Routing passieren dort, nicht in diesem Repo.
>
> Weil der Proxy containerisiert ist, kann er `127.0.0.1`-Host-Ports dieses
> Stacks **nicht** erreichen (jeder Container hat sein eigenes Netzwerk-
> Namespace). Deshalb hängen App und Kong zusätzlich am externen Docker-Netz
> `${EDGE_NETWORK_NAME:-kartslalom-edge}` (siehe `docker/docker-compose.yml`);
> darüber kann der Proxy sie per Containername erreichen:
>
> | Proxy-Ziel | Erreichbar unter |
> | --- | --- |
> | `kart.cheezuscraizt.de` | `http://kartslalom:8080` (im `edge`-Netz) |
> | `kartapi.cheezuscraizt.de` | `http://kong:8000` (im `edge`-Netz) |
>
> Ohne das gemeinsame Netzwerk sind App/Kong nur noch vom Docker-Host selbst
> aus erreichbar (`127.0.0.1:5173` / `127.0.0.1:8000`, siehe unten) — das ist
> beabsichtigt (P1-Fix: vorher waren diese Ports auf allen Interfaces
> veröffentlicht).
>
> **Konkret auf der Proxy-Seite umzusetzen** (im externen nginx-Compose-
> Projekt, nicht in diesem Repo):
>
> 1. Netzwerk `kartslalom-edge` muss existieren, bevor beide Stacks
>    hochfahren: `docker network create kartslalom-edge` (einmalig, egal von
>    welcher Seite) — oder eines der beiden Compose-Projekte legt es nicht
>    als `external` an, sondern besitzt es, das andere hängt sich per
>    `external: true` ein.
> 2. Im nginx-Compose-Projekt den Service an `kartslalom-edge` anschließen:
>    ```yaml
>    services:
>      nginx:
>        # ... bestehende Config ...
>        networks:
>          - default          # bzw. euer bisheriges Netz für andere Subdomains
>          - kartslalom-edge
>    networks:
>      kartslalom-edge:
>        external: true
>    ```
> 3. Zwei neue Server-Blöcke in der nginx-Config, `proxy_pass` auf die
>    Containernamen im `edge`-Netz (NICHT `localhost`/`127.0.0.1`):
>    ```nginx
>    # WICHTIG: nginx loest den Hostnamen bei proxy_pass mit fester Adresse
>    # sonst nur EINMAL beim Start/Reload auf. Startet Kong/App neu und
>    # bekommt eine neue Container-IP, zeigt nginx bis zum naechsten Reload
>    # ins Leere. Mit resolver + Variable wird pro Request neu aufgeloest:
>    resolver 127.0.0.11 valid=10s;
>
>    server {
>        listen 80;
>        server_name kart.cheezuscraizt.de;
>
>        set $upstream_app kartslalom:8080;
>        location / {
>            proxy_pass http://$upstream_app;
>            proxy_set_header Host $host;
>            proxy_set_header X-Real-IP $remote_addr;
>            proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
>            proxy_set_header X-Forwarded-Proto $scheme;
>        }
>    }
>
>    server {
>        listen 80;
>        server_name kartapi.cheezuscraizt.de;
>
>        set $upstream_kong kong:8000;
>        location / {
>            proxy_pass http://$upstream_kong;
>            proxy_set_header Host $host;
>            proxy_set_header X-Real-IP $remote_addr;
>            proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
>            proxy_set_header X-Forwarded-Proto $scheme;
>
>            # Realtime laeuft ueber WebSockets (wss://) -- ohne Upgrade-Header
>            # bricht die Realtime-Verbindung des Browsers ab.
>            proxy_http_version 1.1;
>            proxy_set_header Upgrade $http_upgrade;
>            proxy_set_header Connection "upgrade";
>        }
>    }
>    ```
> 4. Cloudflare-Tunnel-Seite: für beide Hostnamen einen Public-Hostname-
>    Eintrag ergänzen (Zero-Trust-Dashboard oder `ingress:` in der
>    Tunnel-Config, je nachdem wie eure bestehenden Subdomains dort verwaltet
>    werden) — Ziel ist derselbe interne nginx-Service, den ihr auch für die
>    anderen Subdomains schon nutzt (z. B. `http://nginx:80`), NICHT direkt
>    `kartslalom`/`kong`. Falls die Tunnel-Config dateibasiert ist (nicht nur
>    Dashboard-verwaltet), zusätzlich als YAML-Ingress-Regel:
>    ```yaml
>    ingress:
>      - hostname: kart.cheezuscraizt.de
>        service: http://nginx:80
>      - hostname: kartapi.cheezuscraizt.de
>        service: http://nginx:80
>      # ... eure bestehenden Regeln ...
>      - service: http_status:404
>    ```
> 5. Falls für `kartapi.cheezuscraizt.de` bereits eine
>    Cloudflare-Access-Policy geplant ist (siehe Studio-Hinweis unten): die
>    Policy VOR dem ersten produktiven Start aktivieren, nicht danach —
>    sonst ist Studio zwischenzeitlich ungeschützt erreichbar.
>
> `kartapi.cheezuscraizt.de` ist eine **Übergangslösung**: der Browser
> spricht damit direkt mit Kong/Supabase (REST/Auth/Realtime/Storage/
> Functions). Langfristig soll der App-Server stattdessen als
> Backend-for-Frontend (BFF) alle Requests entgegennehmen und intern an Kong
> weiterreichen — dann entfällt diese Subdomain wieder. Das ist ein eigener,
> größerer Umbau und **nicht** Teil dieses Deployments.
>
> **Studio/Dashboard** hängt am selben Kong-Port wie die API (Catch-all-Route
> in `kong.yml`) und ist damit über `kartapi.cheezuscraizt.de` erreichbar,
> sobald der Proxy das durchreicht. Das ist eine bewusste Entscheidung: die
> eigentliche Zugriffskontrolle ist eine Cloudflare-Zero-Trust/Access-Policy
> auf diesem Hostnamen (extern, nicht Teil dieses Repos), nicht Kongs
> Basic-Auth allein. Ohne eine solche Access-Policy ist Studio faktisch
> öffentlich — das sollte auf Cloudflare-Seite bewusst konfiguriert sein.

### 1. Secrets generieren

```bash
cd docker/supabase
cp .env.example .env
sh utils/generate-keys.sh --update-env   # ersetzt Demo-Keys/Passwörter in .env
```

`CRON_SECRET` generiert `generate-keys.sh` nicht mit (kein Supabase-eigener
Wert) — frei wählbares Secret selbst setzen, muss mit dem `x-cron-secret`-
Header übereinstimmen, den der externe Cron-Trigger beim Aufruf von
`user-lifecycle` mitschickt.

`docker/supabase/preflight-check.sh` prüft `.env` gegen bekannte Platzhalter-
/Demo-Werte (u. a. den öffentlichen Supabase-Demo-JWT für `ANON_KEY`/
`SERVICE_ROLE_KEY`) sowie fehlende Pflichtwerte (`CRON_SECRET`) und listet
alle gefundenen Probleme auf einmal auf. Er läuft nicht manuell separat,
sondern ist über `docker/deploy-prod.sh` (Schritt 3) fest verdrahtet — so
kann er nicht versehentlich übersprungen werden.

Danach in `docker/supabase/.env` von Hand setzen (siehe Kommentare in
`.env.example`):

- `ENABLE_EMAIL_AUTOCONFIRM=false` (Dev-Default `true` **muss** in Produktion
  aus sein, sonst ist Signup ohne E-Mail-Bestätigung möglich)
- `SITE_URL=https://kart.cheezuscraizt.de`,
  `API_EXTERNAL_URL=https://kartapi.cheezuscraizt.de`,
  `ADDITIONAL_REDIRECT_URLS=https://kart.cheezuscraizt.de/auth/callback`
- `SMTP_HOST=smtp.resend.com`, `SMTP_PORT=465`, `SMTP_USER=resend`,
  `SMTP_PASS=<RESEND_API_KEY>` (gleicher Resend-Account wie für die
  Welcome-/Lifecycle-Mails der Edge Functions), `SMTP_ADMIN_EMAIL`/
  `SMTP_SENDER_NAME` auf die echte Absenderadresse — **muss zu einer in
  Resend verifizierten Domain gehören**
  ([resend.com/domains](https://resend.com/domains)), sonst `550 The
  <domain> domain is not verified` beim Mailversand. Bei uns ist nur die
  Apex-Domain verifiziert, nicht die App-Subdomain, daher
  `noreply@cheezuscraizt.de`, nicht `noreply@kart.cheezuscraizt.de`
  (gleiche Einschränkung wie bei den Subdomains: nur eine Ebene möglich).

### 2. App-Build auf die Prod-Domain

Root-`.env` (gitignored, auf dem Docker-Host):

```
VITE_SUPABASE_URL=https://kartapi.cheezuscraizt.de
VITE_SUPABASE_ANON_KEY=<ANON_KEY aus docker/supabase/.env>
```

**Wichtig:** Vite backt diese Werte zur **Build-Zeit** in das Bundle ein
(`docker/Dockerfile` Build-Args) — es gibt keine Laufzeit-Konfiguration.
Ändert sich Domain oder Key, reicht kein Container-Restart, es braucht einen
Rebuild (Schritt 4).

### 3. Stack starten

Einmalig, bevor der Stack zum ersten Mal hochfährt, das gemeinsame
Docker-Netz mit dem Reverse-Proxy anlegen (falls das Proxy-Projekt das nicht
bereits selbst tut):

```bash
docker network create kartslalom-edge
```

[`docker/docker-compose.yml`](../docker/docker-compose.yml) bindet den
Supabase-Stack per `include` ein (ohne `dev`-Profil, Projektname
`kartslalom-prod`).
[`docker/docker-compose.edge.yml`](../docker/docker-compose.edge.yml) ist
eine zweite, immer zusätzlich zu übergebende Compose-Datei, die Kong ans
`edge`-Netz hängt — separat gehalten, weil ein zweiter `services.kong:`-Block
direkt in `docker-compose.yml` mit mehreren Docker-Compose-Versionen (bis
mindestens 2.29.7, u. a. dem damaligen GitHub-Actions-Runner-Image) an
`include`-Namenskonflikten scheitert (`services.kong conflicts with imported
resource`); der klassische Mehrdatei-Merge über zwei separate `-f`-Dateien ist
dagegen universell kompatibel. Start über den offiziellen Wrapper
[`docker/deploy-prod.sh`](../docker/deploy-prod.sh) statt direkt per
`docker compose`, damit der Secret-Preflight (Schritt 1) nicht versehentlich
übersprungen werden kann:

```bash
sh docker/deploy-prod.sh
```

(Führt `docker/supabase/preflight-check.sh` aus und bricht bei Demo-/
fehlenden Secrets ab, bevor `docker compose --env-file .env -f
docker/docker-compose.yml -f docker/docker-compose.edge.yml up -d --build`
überhaupt läuft. Das explizite `--env-file` ist wichtig: Compose sucht `.env`
sonst im Verzeichnis der Compose-Datei, `docker/`, nicht im Repo-Root — ohne
den Schalter würden `VITE_SUPABASE_URL`/`VITE_SUPABASE_ANON_KEY` beim Build
still auf leer zurückfallen, wie im Frontend `Invalid supabaseUrl` verursachen
und im `docker compose`-Output nur als leicht übersehbare `WARN`-Zeile
auffallen.)

- **App:** nur `127.0.0.1:5173` auf dem Docker-Host (Debug/lokaler Zugriff),
  extern über `edge`-Netz + Reverse-Proxy erreichbar (s. o.)
- **API/Kong:** nur `127.0.0.1:8000`/`127.0.0.1:8443` auf dem Docker-Host,
  extern ebenfalls über das `edge`-Netz. Studio/Dashboard hängt am selben
  Port (s. o., bewusst so).
- **Postgres (Supavisor):** nur `127.0.0.1:${POSTGRES_PORT}` — kein Service
  in diesem Repo braucht den Host-Port, nicht Teil des `edge`-Netzes.

Alle drei Bind-Adressen sind über `KONG_BIND_ADDR` (`docker/supabase/.env`)
und `POSTGRES_BIND_ADDR` (`docker/supabase/.env`) konfigurierbar, falls doch
einmal ein anderer Zugriffsweg als über den Reverse-Proxy gebraucht wird.

### 4. Migrationen

Erstinstallation (leeres Datenverzeichnis) legt das Schema automatisch über
`docker/supabase/migrate.sh` an und vermerkt dabei jede Migration in
`public._applied_migrations` (dieselbe Tabelle wie `apply-migrations.sh`).
Für alle folgenden Migrationen, direkt auf dem Docker-Host ausführen — bereits
vermerkte Migrationen werden übersprungen:

```bash
cd docker/supabase
sh apply-migrations.sh
```

(`push-to-prod.sh` war für die alte Supabase-Cloud-Anbindung gedacht und wird
nicht mehr gebraucht.)

**Betreiber-Konto:** Die Migration `20260921000002_owner_account_privileges.sql`
setzt `jens@polifka.info` (nur mit bestätigter E-Mail) automatisch auf
`role=admin` / `tier=team` — bei der Bestätigung und bei jedem Login. Nach einer
Neuinstallation reicht also Registrieren + Magic-Link-Klick, kein manuelles SQL.
Das ist nur sicher, solange `ENABLE_EMAIL_AUTOCONFIRM=false` gilt;
`preflight-check.sh` (und damit `deploy-prod.sh`) bricht sonst ab.

**MCP-Server (ab `20261207000001_api_tokens.sql`):** Nach `apply-migrations.sh`
müssen Kong und die Edge-Runtime neu erzeugt werden. Erst dann greifen die neuen
Kong-Plugins (`rate-limiting`, `request-size-limiting`, Route `functions-mcp`) und
das Ressourcenlimit des `functions`-Containers. Dafür `deploy-prod.sh` erneut
ausführen. Ein reines `restart` reicht nicht, weil sich die Umgebungsvariablen von
Kong ändern. Danach muss
`curl -i -X POST https://kartapi.cheezuscraizt.de/functions/v1/mcp` die Antwort
`401` mit `RateLimit-Limit: 120` liefern. Details in
[mcp-server.md](mcp-server.md).

### 5. Backups

```bash
cd docker/supabase
sh backup.sh
```

Sichert einen `pg_dump` der DB sowie `volumes/storage/` in ein datiertes
Archiv unter `docker/supabase/backups/` (letzte 14 Tage werden behalten,
älter wird automatisch gelöscht). Kein Offsite-Sync eingebaut — als nächsten
Schritt empfiehlt sich `rclone`/`rsync` auf ein externes Ziel. Täglich per
Cron/systemd-Timer einplanen, z. B.:

```
0 3 * * * cd /pfad/zum/repo/docker/supabase && sh backup.sh >> backup.log 2>&1
```

## App-Container: Dockerfile und nginx-Konfiguration

[`docker/Dockerfile`](../docker/Dockerfile) beschreibt einen zweistufigen Build:

1. **Builder-Stage** (`node:24-alpine`): Abhängigkeiten installieren
   (`npm ci --ignore-scripts`), `npm run build` ausführen (die `VITE_*`-Werte
   kommen als Build-Args).
2. **Serve-Stage** (`nginxinc/nginx-unprivileged`): läuft als non-root auf Port
   8080; nur das Build-Ergebnis (`dist/`) sowie die nginx-Konfiguration werden in
   das finale Image übernommen.

[`docker/nginx.conf`](../docker/nginx.conf) konfiguriert:

- **SPA-Routing**: `try_files $uri $uri/ /index.html` — alle Pfade landen auf
  `index.html`, das clientseitige Routing übernimmt React Router (siehe
  [architektur.md](architektur.md#routing-und-zugriffszonen)).
- **Caching/Kompression**: Gzip für Text-/JSON-/SVG-Inhalte, `Cache-Control: immutable`
  für Assets unter `/assets/` (Vite versieht sie mit Content-Hash).
- **Security-Header**: `X-Frame-Options`, `X-Content-Type-Options`,
  `Referrer-Policy`, `Permissions-Policy`, sowie eine CSP mit
  `connect-src` fest auf `kartapi.cheezuscraizt.de` (REST/Auth/Realtime).
  Ändert sich die API-Domain, muss diese Zeile manuell angepasst und das
  Image neu gebaut werden (statische Datei, kein Templating).

