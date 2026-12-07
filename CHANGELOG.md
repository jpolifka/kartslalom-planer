# Changelog

## Unreleased

### Added
- **MCP-Server für Strecken und Hindernisse** (`supabase/functions/mcp/`, Doku `docs/mcp-server.md`): KI-Clients wie Claude können eigene Strecken auflisten und lesen, Strecken anlegen und Hindernisse platzieren, verschieben und entfernen. Auth über persönliche API-Tokens (Einstellungen → KI-Zugriff, Scope lesen/schreiben, Ablauf 1–365 Tage, widerrufbar, nur Hash gespeichert). Freigegeben ab Tarif aus `app_config.mcp_required_tier` (Default `pro`). Der Schutz gegen Überlast liegt auf mehreren Ebenen: Kong-Rate-Limit (120/min pro IP) und Body-Limit, isolierter Edge-Worker mit RAM-/CPU-Limit, 60 Requests/min pro Token, Item- und Größenlimits. Der `functions`-Container ist jetzt auf 512 MB und 1 CPU begrenzt. Migration `20261207000001_api_tokens.sql`.

### Changed
- Dependency-Sammelupdate 2026-12 (ersetzt Dependabot-PRs #62, #66, #67, #68, #69,
  #73, #74, #75): Studio 2026.11.23, Realtime v2.178.1, Storage-API v1.100.0,
  edge-runtime v1.80.0, Postgres 17.12.0.005, Playwright-Image v1.65.2;
  `lucide-react` 0.378 → **1.x** (Major, alle verwendeten Icons weiter vorhanden),
  `ws` 8.23; übrige npm-Pakete per `npm update` auf aktuelle Minor-/Patch-Stände.
- Docker-Images aktualisiert: Studio 2026.11.16, GoTrue v2.197.0, PostgREST v14.18,
  Realtime v2.165.0, Storage-API v1.95.0, postgres-meta v0.100.0, edge-runtime v1.79.1,
  Postgres 15.20.0.000, Supavisor 2.10.1. Kong (`3.9`), imgproxy (`v3`), Mailpit (`v1`)
  und nginx (`1.30-alpine`) nutzen jetzt schwebende Minor-/Major-Tags statt Voll-Pins.
  Dependabot für Docker/Compose/npm ergänzt.
- Major-Updates: Postgres 15 → **17.12** (`supabase/postgres`), PostgREST v14 → **v16.5**, imgproxy v3 → **v4**, Node 22 → **24** (Dockerfiles + CI). Prod-DB ist noch leer, daher wird Prod für Postgres 17 einmal komplett neu aufgebaut (`down -v`, Datenverzeichnis löschen, `deploy-prod.sh`) — kein dump/restore nötig. Bei künftigen Postgres-Major-Wechseln mit echten Daten wäre dump/restore nötig. Unit, Integration, Security-Smoke und E2E grün. Unit, Integration und Security-Smoke grün.

### Security
- `npm audit`: 3 high behoben — `react-router` < 7.18.5 (GHSA-2rq8-3rm6-2w8f,
  GHSA-qhgm-jj2j-75wj; betrifft SSR/turbo-stream, für die SPA geringes Risiko) und
  `dompurify` < 3.5.0 (GHSA-hrxw-jjj6-2g2j, transitiv). Nur Lockfile, kein Major-Bump.
- `npm audit`: 8 gemeldete Schwachstellen behoben (3 high: `nanoid`, `postcss`,
  `react-router`; 5 moderate: `@vitest/mocker`, `dompurify`), zuletzt der Grund für
  das rote `npm audit`-Gate im `full-test`-Workflow. Reine Patch-/Minor-Updates
  innerhalb der bestehenden `package.json`-Versionsgrenzen (`react-router-dom`
  7.17.0 → 7.18.4, `vitest`/`@vitest/coverage-v8` 4.1.9 → 4.1.11 — deklarierte
  Untergrenze dafür explizit angehoben, damit ein künftiges `npm ci` nicht
  stillschweigend wieder auf die verwundbare Version zurückfällt — `postcss`,
  `nanoid`, `dompurify` sind transitiv und ohne `package.json`-Änderung
  mitgezogen). Kein `--force`, kein Major-Bump von `react-router`.

### Fixed
- Lokale Unit-Tests (`docker-compose.unit.yml`) schlugen seit dem Bump auf
  `node:26-alpine` in `storage.test.ts` fehl (26 Tests): Ab Node 25 überdeckt das
  eingebaute Node-`localStorage` das von jsdom. Vitest startet die Worker jetzt mit
  `--no-experimental-webstorage` (`vite.config.ts`). Die CI (Node 24) war nicht betroffen.
- `docker-compose.yml` (Produktion) liess sich mit mehreren Docker-Compose-Versionen
  (bis mindestens 2.29.7, u. a. dem damaligen GitHub-Actions-Runner-Image) nicht
  validieren/starten: `services.kong conflicts with imported resource`. Ursache: ein
  zweiter `services.kong:`-Block direkt in `docker-compose.yml`, gedacht als Ergänzung
  um das `edge`-Netz für den bereits per `include` eingebundenen Kong-Service — von
  diesen Compose-Versionen nicht als Merge, sondern als Namenskonflikt behandelt. Der
  `full-test`-CI-Workflow (`workflow_dispatch`) scheiterte dadurch schon im
  Validierungsschritt, bevor überhaupt ein Stack startete oder eine Migration lief;
  dasselbe Kommando läuft unverändert bei jedem `sh docker/deploy-prod.sh` — je nach
  Compose-Version auf dem Docker-Host potenziell auch dort. Behoben durch Auslagern der
  Netz-Ergänzung in eine separate Datei (`docker/docker-compose.edge.yml`), die per
  klassischem Mehrdatei-Merge (`-f docker-compose.yml -f docker-compose.edge.yml`) statt
  über `include` ergänzt wird — dieser Mechanismus ist über alle getesteten
  Compose-Versionen hinweg kompatibel.
- `full-test`-CI-Workflow: Nach obigem Compose-Fix kam der Lauf erstmals bis zum
  Playwright-Schritt — dort scheiterten alle 12 E2E-Tests beim allerersten
  Seiteninteraktionsversuch. Ursache: Der Workflow erzeugte `docker/supabase/.env`
  (Secrets für den Supabase-Stack), aber nie das `.env.local` im Projekt-Root, aus dem
  der Vite-Dev-Server `VITE_SUPABASE_URL`/`-ANON_KEY` zur Laufzeit liest (Bind-Mount,
  siehe `docker-compose.dev.yml`). Ohne diese Datei bleibt `VITE_SUPABASE_URL`
  `undefined`, `supabase.auth.getSession()` in `main.tsx` löst nie auf, und die App
  hängt dauerhaft im „Laden…“-Zustand — jeder E2E-Test lief dadurch in einen Timeout.
  Neuer Schritt erzeugt `.env.local` jetzt genauso, wie es lokale Entwicklung laut
  README manuell tut (`VITE_SUPABASE_URL=http://localhost:8000` + `ANON_KEY` aus
  `docker/supabase/.env`).
- `full-test`-CI-Workflow: Nach obigem `.env.local`-Fix lud die App zwar, aber Klicks
  auf „Neue Strecke" (ruft sofort `create_track()` per RPC auf) navigierten nie zum
  Editor. Ursache: Kong ist per Default nur auf `127.0.0.1` gebunden
  (`KONG_BIND_ADDR`, bewusster P1-Sicherheits-Fix). Der `--add-host=host.docker.
  internal:host-gateway`-Mechanismus im Playwright-Container (nötig, damit der
  Browser darin Kong erreicht) löst auf einem echten Linux-Docker-Host (GitHub-
  Actions-Runner) zur Docker-Bridge-Gateway-IP auf, nicht zu `127.0.0.1` — ein nur
  auf `127.0.0.1` gebundener Port ist von dort aus unerreichbar. Docker Desktop
  (lokal, macOS/Windows) hat dafür eine eigene, großzügigere Sonderbehandlung von
  `host.docker.internal`, die das lange verdeckt hat. Betrifft nur den ephemeren,
  danach verworfenen CI-Stack — `full-test` setzt `KONG_BIND_ADDR=0.0.0.0` jetzt
  gezielt für diesen einen Lauf; lokale und Produktions-Defaults bleiben
  unverändert `127.0.0.1`.

### Added
- Formationen können jetzt tatsächlich zur öffentlichen Bibliothek eingereicht werden
  (`submit_custom_formation`, Button „Zur Bibliothek einreichen" im Formation-Editor).
  Bisher gab es dafür keinen Weg: `status="submitted"`/`"rejected"` existierten im Schema
  und in der Admin-Übersicht (`/admin/formations`, Filter „Eingereicht"), aber kein
  Client-Ablauf setzte sie je, wodurch der Filter nie etwas anzeigte. Neu außerdem
  `admin_reject_custom_formation` als Gegenstück zum bestehenden „In Bibliothek
  aufnehmen" — Ablehnung ist kein Löschen, die Formation bleibt beim Owner und kann
  überarbeitet und erneut eingereicht werden. `admin_promote_to_library` setzt den
  Review-Status des Originals nach dem Aufnehmen zurück (`shared`/`private`), statt es
  für immer als „submitted" in der Queue hängen zu lassen.

### Security
- Die beiden neuen RPCs (und die redefinierte `admin_promote_to_library`) revoken
  `EXECUTE` von `public`/`anon` explizit, statt sich allein auf das globale
  `alter default privileges` aus der Grant-Härtung (2.6.1) zu verlassen — dessen Wirkung
  gilt nur für die Rolle, die diese Anweisung ausgeführt hat, nicht für eine frisch per
  `apply-migrations.sh` angelegte Funktion, wenn deren erster Ausführungsversuch (als
  Rolle `postgres`) ohne Owner-Konflikt sofort durchläuft. Am lokalen Stack verifiziert.
- `apply-migrations.sh` führte neue Migrationen zuerst als Rolle `postgres` aus. Eine
  dabei neu angelegte Funktion konnte dadurch zusätzlich `anon`-EXECUTE erben
  (Postgres' PUBLIC-Default für `postgres`, anders als für `supabase_admin` seit der
  Grant-Härtung); außerdem konnte ein `revoke`-Statement in einer Migration unbemerkt
  wirkungslos bleiben, wenn `postgres` das Zielobjekt nicht besitzt. Primärrolle jetzt
  `supabase_admin` (wie bei der Erstinstallation), `postgres` nur noch Fallback. Neuer
  Grant-Audit am Skriptende bricht ab, falls `anon` doch Zugriff auf eine nicht dafür
  vorgesehene RPC hätte. `debug_list_function_grants()` bekommt zusätzlich ein eigenes,
  explizites Revoke.

### Changed
- Polygon-Auswahl im Kartenausschnitt-Dialog ist jetzt wie die anderen Premium-Features
  (Luftbild, Share-Links, Versionshistorie, PNG-Export) für den Free-Tarif gesperrt
  (`useTier().canUsePolygonArea`, war definiert, aber bisher nicht ausgewertet).
  Reine UX-Sperre, kein serverseitiges Enforcement.
- CI läuft wieder bei reinen Dokumentationsänderungen: der Pfadfilter (`paths-ignore` für
  `docs/**` und `**/*.md`) ist entfernt. Er ließ die Required Checks `build` und
  `security-smoke` bei Doku-PRs ausfallen, sodass diese nicht mergebar waren; zudem sind
  `docs/user/**/*.md` per `?raw` in die App gebündelt. Löst die entsprechende Aussage unter
  2.6.1 ab.
- Vite-Chunking (`manualChunks`) gezielt statt per Substring-Match auf `"react"`: React,
  Router/Query/Supabase/Markdown und Icons liegen in stabilen Fremdcode-Chunks
  (`react`, `vendor`), der App-Chunk sinkt von ca. 450 kB auf ca. 240 kB. Gesamtgröße
  unverändert, Export-Bibliotheken bleiben lazy.
- `docs/architektur.md` an den aktuellen Stand angepasst; `CLAUDE.md` und PR-Vorlage mit
  Dokumentationsprüfung ergänzt; veraltete Angaben in `build-und-deployment.md`,
  `supabase/migrations/README.md`, `CONTRIBUTING.md` und `.env.test.example` korrigiert.

- Fachdokumentation gegen den Code abgeglichen und korrigiert: `persistenz.md`,
  `kartenintegration.md`, `bedienung.md`, `zeichenflaeche.md`, `formationen.md`,
  `export.md`, `validierung.md` (u. a. veraltete `App.tsx`-Verweise, fehlende
  Kartenanbieter/WMS, Tastaturkürzel). Nutzerhilfe (`docs/user/`): Speichern mit
  Anmeldung ersetzt den Browser-Stand statt ihn zu ergänzen, fehlende Kürzel
  (Alles auswählen, Kopieren, Einfügen), Kontolöschung inkl. eigener Formationen,
  Kartenhintergrund nur in SVG/PDF.

### Removed
- Ungenutzter Prototyp `src/mvp.react`, ungenutzte Komponente `AppShell`, veraltete
  Qualitäts-Notiz `memory/project_quality_baseline.md`.

## 2.6.1

### Security
- **SVG-/XML-Injection im Export geschlossen**: Formation-Labels und Karten-Attribution
  landeten unescaped im generierten SVG (betrifft SVG-Download, PDF- und PNG-Export) — ein
  frei benannter eigener Formationsname konnte aktive Elemente einschleusen. Jetzt
  konsequent escaped, mit Injection-Tests für `<script>`, `<foreignObject>`,
  Event-Handler und XML-Sonderzeichen.
- **RPC-Ausführungsrechte systematisch gehärtet**: `anon` hatte zuvor auf praktisch allen
  RPCs EXECUTE — sowohl über eine self-hosted-spezifische Default-Privilege-Regel als auch
  über PostgreSQLs eingebauten PUBLIC-Default (beide unabhängig voneinander revoked). Nur
  die zwei bewusst öffentlichen RPCs (`get_library_formations`, `get_track_by_share_token`)
  bleiben freigegeben. Neuer automatisierter Test prüft das dynamisch über den gesamten
  `public`-Funktionsbestand statt per Stichprobe.
- **Kong-CORS-Wildcard geschlossen**: Das CORS-Plugin lief an 15 API-Routen
  (auth/rest/storage/functions/realtime) ohne Origin-Einschränkung; jetzt explizite
  Allowlist statt `Access-Control-Allow-Origin: *`.
- **Welcome-Mail idempotent**: wiederholte Aufrufe im 5-Minuten-Fenster lösen keine
  Mehrfach-Mails mehr aus; ein Claim wird bei fehlgeschlagenem Versand (z. B.
  Resend-Fehler) korrekt zurückgerollt statt den Nutzer dauerhaft zu blockieren.
- **Account-Löschung vervollständigt**: der self-hosted Live-Pfad rief die
  Bereinigungs-RPC nicht auf und löschte persönliche Custom-Formationen dadurch nicht
  wirklich (nur ownerlos statt entfernt) — jetzt korrekt, live verifiziert.
- Öffentlicher Share-Link-Lesepfad ohne unnötigen Row-Lock; Notfall-Rate-Limit von 120 auf
  3000 Aufrufe/Stunde angehoben (war zugleich einzige aktive Schutzschicht und DoS-Vektor
  gegen den Link-Eigentümer).

### Fixed
- Produktionsbuild (`npm run build`) wieder grün — ein ES2021-only API (`String.replaceAll`)
  kompilierte nicht gegen das ES2020-Ziel des Projekts.

## 2.6.0

### Changed
- **Kartenanbieter-Abstraktion**: Der Satellitenbild-Hintergrund läuft jetzt über eine
  generische Provider-Registry (`map_provider_id`-Spalte statt Boolean-Flag) statt
  verstreuter Esri/OSM-Ternaries — Grundlage für weitere Kartenanbieter.
- **RLP-DOP20 statt Esri World Imagery**: Der Luftbild-Hintergrund nutzt jetzt
  ausschließlich den amtlichen WMS-Dienst RLP-DOP20; Esri wurde vollständig entfernt
  (Esri erlaubte den kostenlosen Zugriff nur für "Noncommercial Use").

### Security
- Export-Proxy für den WMS-Kartenhintergrund gehärtet, Gast-Export-Fetch abgesichert,
  `save_track`-Rechte in einer zweiten Review-Runde nachgeschärft.

### Fixed
- **Bibliotheks-Formationen**: "Meine Hindernisse" zeigte durch einen fehlenden
  Owner-Filter fälschlich auch fremde, in die Bibliothek aufgenommene Formationen an;
  das Öffnen einer solchen Formation scheiterte gleichzeitig mit "Kein Zugriff", weil
  die Berechtigungs-RPC die Bibliotheks-Mitgliedschaft nicht kannte. Behoben:
  `fetchCustomFormations` filtert jetzt nach `owner_id`; `get_my_formation_permission`
  und `duplicate_custom_formation` kennen `is_library=true` jetzt als Read-only-Zugriff
  für alle eingeloggten Nutzer (Admins behalten vollen Bearbeitungszugriff auf jede
  fremde Formation).
- Export: Raster in SVG/PDF gedämpft dargestellt, bei PNG-Export vollständig entfernt
  statt nur den weißen Hintergrund wegzulassen.
- Lokaler OTP-Login-Flow im Dev-Setup vollständig repariert.

## 2.5.0

### Added
- **PNG-Export** (Pro): Streckenplan als PNG mit weißem oder transparentem
  Hintergrund exportierbar, direkt im Download-Menü des Editors. Erster
  Feature-Slice unter `src/features/png-export/`.
- **Öffentliche Track-Share-Links** (Pro/Team): widerrufbare, anmeldungsfreie
  Nur-Lese-Links auf eine Strecke (`/share/:token`). 1 aktiver Link pro
  Strecke, kein Ablaufdatum per Default, jederzeit widerrufbar — neues
  Erzeugen ersetzt den alten Link. Details in `docs/track-share-links.md`.

### Security
- Neue RPCs `create_track_share_link`/`revoke_track_share_link`/
  `get_track_by_share_token`: Ownership-, Account- und Tier-Prüfung für die
  Erzeugung, reduzierter öffentlicher Feldsatz ohne Eigentümerdaten/
  Geokoordinaten, einfacher Rate-Limit-Zähler pro Token.
- Öffentlicher Share-Viewer zeigt bewusst keinen Kartenhintergrund (Esri-
  Nutzungsbedingungen erlauben kostenlosen Zugriff nur für "Noncommercial
  Use"; aktuell unkritisch, da kein monetäres Modell aktiv ist, aber vor
  echter Bezahlung neu zu bewerten — siehe `docs/track-share-links.md`) und
  rendert das SVG über ein `<img data:>`-Element statt
  `dangerouslySetInnerHTML`, um Stored-XSS über Custom-Formation-Labels für
  anonyme Besucher auszuschließen.

### Fixed
- Lokale Dev-Umgebung: `docker/supabase/.env.example` zeigte noch auf die
  SMTP-Werte des ursprünglichen Supabase-Templates (`supabase-mail`:2500,
  inbucket) statt auf den tatsächlich verwendeten Mailpit-Dienst
  (`supabase-mailpit`:1025) — frische Setups bekamen dadurch einen
  kaputten Login (500 bei OTP-Anfrage, Mail-Zustellung schlägt fehl).

## 2.2.1

### Fixed
- Der automatische Security-Smoke-CI-Job (ephemerer self-hosted Supabase-Stack im Runner)
  schlug seit Einführung zuverlässig fehl: Der Supavisor-Pooler-Container crash-loopte auf
  GitHub-Actions-Runnern, weil sein Entrypoint beim Setzen von `ulimit -n 100000` ohne
  ausreichende Rechte sofort abbrach. Explizites `ulimits`-Limit auf dem Service behoben.
- Ein redundanter, expliziter Migrations-Schritt in der ephemeren CI-Pipeline versuchte,
  bereits automatisch angewendete Migrationen erneut auszuführen und scheiterte dabei an
  einer geänderten Funktionssignatur (`admin_list_tracks`). Schritt entfernt — Migrationen
  laufen bei frischen Stacks bereits automatisch beim Datenbank-Start.
- Der Security-Test-Docker-Build scheiterte im CI-Runner an fehlenden Leserechten auf
  Postgres-Laufzeitdateien im Build-Context. `.dockerignore` um die Supabase-Laufzeitdaten
  ergänzt.
- Der manuelle `full-test`-Workflow (`workflow_dispatch`) validierte die Compose-Konfiguration
  vor Erzeugung der dafür nötigen `.env`-Datei und schlug dadurch zuverlässig fehl.

### Changed
- CI-Trigger vereinfacht: `push` läuft nur noch auf `main`, um doppelte Läufe bei offenen
  Pull Requests zu vermeiden. Reine Dokumentationsänderungen (`docs/**`, `**/*.md`) lösen
  keinen CI-Lauf mehr aus.

## 2.2.0

### Fixed
- Trackname wird jetzt serverseitig einheitlich auf 100 Zeichen begrenzt (`create_track`,
  `rename_track`, `create_track_from_version`) — zu lange Namen schlagen mit `invalid_name`
  fehl, statt ungeprüft gespeichert zu werden.
- Das Tier-Track-Limit (`create_track`, `create_track_from_version`) ist jetzt race-sicher:
  parallele Aufrufe desselben Nutzers am Limit können das Limit nicht mehr durch eine
  Count-dann-Insert-Race-Condition überschreiten (`FOR UPDATE`-Sperre auf der Profilzeile).

### Security
- Neue Tests: anonymer Aufruf von `create_track_from_version` (`permission denied`),
  gelöschter Account, Namenslänge (Grenzfall und Überschreitung), parallele Aufrufe am
  Tier-Limit für `create_track` und `create_track_from_version`.

## 2.1.0

### Added
- Versionen können jetzt als eigenständige neue Strecke gespeichert werden
  ("Speichern unter"), ohne die Ursprungsstrecke zu verändern.
- Neuer Button „Als neue Strecke speichern" in der Versionsliste im Dashboard.
- Neuer Button „Speichern unter…" im schreibgeschützten Vorschau-Banner im Editor.
- Neue Integrations-, Unit- und E2E-Tests für den Save-As-Workflow.

### Security
- Neue RPC `create_track_from_version`: Ownership-, Account-, Tier-, Tracklimit- und
  Satellite-Prüfung, nur für `authenticated` ausführbar (Least-Privilege).
