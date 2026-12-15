# upce-mcp

Osobní MCP server pro Moodle a IS/STAG Univerzity Pardubice (jeden uživatel, Streamable HTTP).

> **Neoficiální projekt.** Není spojený s Univerzitou Pardubice ani jí není schválený. Používáš ho na vlastní odpovědnost.
>
> **Přihlašování a odhlašování zkoušek zatím nebylo vyzkoušené naživo**, jen v testech proti napodobenině STAGu. Výsledek si vždy ověř přímo ve STAGu.

## Tooly
- **Moodle, jen čtení:** `moodle_courses`, `moodle_deadlines`, `moodle_assignment_detail`, `moodle_grades`, `moodle_course_contents`
- **STAG, čtení:** `stag_schedule`, `stag_exams`, `stag_subjects`, `stag_grades`, `stag_syllabus`, `stag_write_log`
- **STAG, skutečný zápis:** `stag_exam_register`, `stag_exam_unregister`
- **Ostatní:** `week_overview`, `login_link`

Zápis je dvoufázový. První volání vrátí náhled a `confirmation_id` (5 minut, jedno použití), druhé s `confirm: true` provede akci. Před zápisem se termín načte znovu, požadavek odejde přesně jednou a výsledek se ověří novým načtením ze STAGu. Duplicita se hlídá podle předmětu a typu termínu, protože zápočet a zkouška jsou ve STAGu samostatné termíny.

## Přihlášení
Škola používá Microsoft SSO, takže server heslo nezná a sám se znovu nepřihlásí.
- Ticket STAGu platí nejvýš 90 dní, od 80. dne server upozorňuje. Platnost tokenu Moodlu škola neuvádí.
- Po vypršení vrátí tool odkaz platný 15 minut (nebo použij `login_link`). Otevři ho v zařízení, které se na `PUBLIC_URL` dostane. STAG se uloží sám, u Moodlu vložíš adresu jednoho odkazu.
- Obnovené tokeny jsou v `/data/tokens.json` (600) ve volume a mají přednost před `.env`.

## Nasazení na server
Jak server zpřístupníš, je na tobě. Stačí HTTPS adresa, na kterou se klient dostane:
- **Privátní síť** (Tailscale, WireGuard…): doporučeno, server není vidět z internetu. Kroky níže ukazují tuhle variantu.
- **Veřejná doména** přes reverzní proxy: server pak chrání jen `MCP_AUTH_TOKEN`. Kdo ho získá, uvidí tvoje školní údaje a může tě přihlašovat a odhlašovat ze zkoušek.
- **Jen na vlastním počítači**: `http://127.0.0.1:3020`.

Adresu nastav jako `PUBLIC_URL` v `.env`. Proxy nesmí logovat adresy požadavků, návrat ze STAGu v nich nese přihlašovací ticket.

1. Zkopíruj projekt do `/opt/upce-mcp` a `.env` zvlášť s právy 600 (vzor je `.env.example`).
2. `docker compose up -d --build`, pak `curl http://127.0.0.1:3020/healthz` vrátí `ok`.
3. Do `/etc/caddy/Caddyfile` přidej `deploy/Caddyfile.snippet`, pak `caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile` a `systemctl reload caddy`.
4. Při použití Tailscale povol ve firewallu port 8448 jen z rozhraní `tailscale0`.

Aktualizace: zkopíruj soubory a spusť znovu krok 2. `docker compose down -v` smaže volume i s tokeny a záznamem zápisů.

## Připojení klienta
Adresa je `<PUBLIC_URL>/mcp`, hlavička `Authorization: Bearer <MCP_AUTH_TOKEN>`.

```sh
claude mcp add --transport http --scope user upce https://upce.example.com/mcp --header "Authorization: Bearer <MCP_AUTH_TOKEN>"
```

Klienti s konfigurací v JSON:
```json
{ "mcpServers": { "upce": { "type": "http", "url": "https://upce.example.com/mcp", "headers": { "Authorization": "Bearer <MCP_AUTH_TOKEN>" } } } }
```

## Data
SQLite ve volume obsahuje cache (rozvrh 6 h, kurzy 12 h, předměty 24 h, obsah kurzu 1 h, úkoly 30 min, sylaby 7 dní) a záznam zápisů. Termíny, kapacity a známky se necachují.

## Vývoj
`npm ci && npm test` (Node 24+). Testy nikdy nevolají skutečný STAG.

## Licence
[MIT](LICENSE)
