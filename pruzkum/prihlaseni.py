#!/usr/bin/env python3
"""Krok 0: prihlaseni pres prohlizec + POUZE CTECI overeni Moodlu a STAGu.
Tokeny uklada do ../.env (600) a nikdy je nevypisuje. Souhrn bez tokenu: vystup.json.
Pouziti: prihlaseni.py [stag] [moodle] [overit]   (bez parametru vse)"""
import base64, getpass, subprocess, time, hashlib, http.server, json, os, re, secrets, sys, urllib.error, urllib.parse, urllib.request, webbrowser
from pathlib import Path

HERE = Path(__file__).resolve().parent
ENV, OUT = HERE.parent / ".env", HERE / "vystup.json"
MOODLE, STAG, PORT = "https://moodle.upce.cz", "https://stag-ws.upce.cz/ws", 8765

def load():
    return dict(l.split("=", 1) for l in ENV.read_text().splitlines() if "=" in l and not l.startswith("#")) if ENV.exists() else {}

def save(key, val):
    e = load(); e[key] = val
    fd = os.open(ENV, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600); os.fchmod(fd, 0o600)
    with os.fdopen(fd, "w") as f: f.write("".join(f"{k}={v}\n" for k, v in e.items()))

CHROME = os.environ.get("PRES_CHROME") == "1"  # URL jen vypsat, Moodle odkaz cist ze schranky

def otevri(url):
    if CHROME: print("URL:", url, flush=True)
    else: webbrowser.open(url)

def ze_schranky():
    for _ in range(900):
        t = subprocess.run(["pbpaste"], capture_output=True, text=True).stdout
        if t.startswith("moodlemobile://token="):
            subprocess.run(["pbcopy"], input="", text=True); return t
        time.sleep(1)
    sys.exit("Odkaz se ve schránce neobjevil.")

def login_stag():
    path, got = "/" + secrets.token_urlsafe(16), {}
    class H(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def do_GET(self):
            u = urllib.parse.urlsplit(self.path)
            t = urllib.parse.parse_qs(u.query).get("stagUserTicket", [""])[0] if u.path == path else ""
            ok = bool(re.fullmatch(r"[\w.+/=-]+", t)) and t != "anonymous"
            if ok: got["t"] = t
            self.send_response(200 if ok else 404); self.send_header("Content-Type", "text/html; charset=utf-8"); self.end_headers()
            # hned smazat ticket z adresniho radku
            self.wfile.write(("<script>history.replaceState(null,'','/')</script>" + ("Hotovo, vrať se do terminálu." if ok else "Ticket nepřišel.")).encode())
    q = urllib.parse.urlencode({"originalURL": f"http://127.0.0.1:{PORT}{path}", "longTicket": 1, "onlyMainLoginMethod": 1})
    print("STAG: v prohlížeči potvrď upozornění a přihlas se školním účtem…")
    with http.server.HTTPServer(("127.0.0.1", PORT), H) as s:
        otevri(f"{STAG}/login?{q}")
        while "t" not in got: s.handle_request()
    save("STAG_TICKET", got["t"]); print("STAG: ticket uložen do .env")

def login_moodle():
    passport = secrets.token_hex(8)
    q = urllib.parse.urlencode({"service": "moodle_mobile_app", "passport": passport, "urlscheme": "moodlemobile", "confirmed": 1})
    otevri(f"{MOODLE}/admin/tool/mobile/launch.php?{q}")
    print("MOODLE: přihlas se. Na stránce pak klikni pravým na odkaz/tlačítko pro otevření aplikace\n"
          "a dej „Kopírovat adresu odkazu“ (začíná moodlemobile://token=).")
    m = re.search(r"token=([\w+/=%-]+)", ze_schranky() if CHROME else getpass.getpass("Vlož ji sem (nezobrazí se) a Enter: "))
    if not m: sys.exit("V textu není token=…; spusť znovu: prihlaseni.py moodle overit")
    b = urllib.parse.unquote(m[1]); parts = base64.b64decode(b + "=" * (-len(b) % 4)).decode().split(":::")
    if parts[0] != hashlib.md5((MOODLE + passport).encode()).hexdigest(): sys.exit("Podpis nesedí (odkaz je z jiného pokusu).")
    save("MOODLE_TOKEN", parts[1]); print("MOODLE: token uložen do .env")

def call(req):
    try:
        with urllib.request.urlopen(req, timeout=40) as r: body = r.read().decode()
    except urllib.error.HTTPError as e:
        return {"chyba": f"HTTP {e.code}: {e.read().decode(errors='replace')[:300]}"}
    try: return json.loads(body)
    except ValueError: return {"chyba": "neni JSON: " + body[:200]}

def stag(ticket, svc, **p):
    r = urllib.request.Request(f"{STAG}/services/rest2/{svc}?" + urllib.parse.urlencode({**p, "outputFormat": "JSON"}))
    r.add_header("Authorization", "Basic " + base64.b64encode(f"{ticket}:".encode()).decode())
    return call(r)

def moodle(token, fn, **p):
    return call(urllib.request.Request(f"{MOODLE}/webservice/rest/server.php",
        urllib.parse.urlencode({"wstoken": token, "wsfunction": fn, "moodlewsrestformat": "json", **p}).encode()))

def short(d):
    if isinstance(d, dict) and "chyba" in d: return d
    for v in (d.values() if isinstance(d, dict) else [d]):
        if isinstance(v, list): return {"pocet": len(v), "pole": sorted(v[0]) if v and isinstance(v[0], dict) else []}
    return {"klice": sorted(d) if isinstance(d, dict) else str(type(d))}

def verify():
    e, o = load(), {}
    if t := e.get("MOODLE_TOKEN"):
        i = moodle(t, "core_webservice_get_site_info")
        o["moodle"] = {k: i.get(k) for k in ("release", "errorcode", "message", "chyba") if i.get(k)}
        o["moodle"]["funkce"] = sorted(f["name"] for f in i.get("functions", []))
        if i.get("userid"): o["moodle"]["kurzy"] = short(moodle(t, "core_enrol_get_users_courses", userid=i["userid"]))
    if t := e.get("STAG_TICKET"):
        u = stag(t, "help/getStagUserListForActualUserV2")
        roles = u.get("stagUserInfo") or []
        o["stag"] = {"role": [{k: r.get(k) for k in ("role", "roleNazev", "fakulta")} for r in roles]}
        if not roles: o["stag"]["odpoved"] = short(u)
        obd = stag(t, "kalendar/getAktualniObdobiInfo"); rok, sem = obd.get("akademRokInteligentne"), obd.get("semestrInteligentne")
        for n, r in enumerate([r for r in roles if r.get("osCislo")]):
            a = {"stagUser": r["userName"], "osCislo": r["osCislo"]}
            term = stag(t, "terminy/getTerminyProStudenta", **a)
            s = {"terminy": short(term), "duvody": sorted({str(x.get("textDuvoduProcNelzeZapsatOdepsat")) for x in term.get("termin", []) if not x.get("lzeZapsatOdepsat")}),
                 "lze_zapsat_odepsat": sum(bool(x.get("lzeZapsatOdepsat")) for x in term.get("termin", [])), "zapsan": sum(bool(x.get("zapsan")) for x in term.get("termin", [])),
                 "rozvrh": short(stag(t, "rozvrhy/getRozvrhByStudent", **a, rok=rok, semestr=sem)),
                 "predmety": short(stag(t, "predmety/getPredmetyByStudent", **a, rok=rok, semestr=sem)),
                 "znamky": short(stag(t, "znamky/getZnamkyByStudent", **a, rok=rok))}
            o["stag"][f"studium_{n + 1}"] = s
    OUT.write_text(json.dumps(o, ensure_ascii=False, indent=1)); print(f"Souhrn (bez tokenů) je v {OUT}")

if __name__ == "__main__":
    steps = sys.argv[1:] or ["stag", "moodle", "overit"]
    for s in steps: {"stag": login_stag, "moodle": login_moodle, "overit": verify}[s]()
