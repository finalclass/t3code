/**
 * `narzedzia/szukaj.py`, the memory search tool Add bot writes for every bot, verbatim. When pasting
 * a new version, escape backslashes, backticks and `${`, write the byte order mark as `\uFEFF`,
 * then update the sum in the test.
 */

export const BOT_SEARCH_TOOL_FILE = "narzedzia/szukaj.py";

// oxlint-disable-next-line t3code/no-em-dash-copy -- the script's exact contents, not product copy
export const botSearchTool = `#!/usr/bin/env python3
"""Wyszukiwanie pełnotekstowe we wpisach pamięci bota (folder pamiec/).

Użycie:  python3 -I narzedzia/szukaj.py "słowa zapytania" [-n 8]

Indeks (pamiec/.indeks.sqlite) jest pochodną plików .md: skrypt uaktualnia go
przyrostowo przed każdym wyszukiwaniem i odbudowuje, gdy jest uszkodzony.
Plik indeksu można w każdej chwili skasować. Skrypt nigdy nie zmienia plików .md.

Dopasowanie: tekst i zapytanie są sprowadzane do małych liter bez znaków
diakrytycznych (ł→l). Każde słowo zapytania rozwija się w kilka form: obcięcie
typowych polskich końcówek (dopasowanie prefiksowe dla tematów od 5 liter,
a dla krótszych tylko temat + znana końcówka), wymiany spółgłosek w miejscowniku
i mianowniku l.mn. (projekt/projekcie, agent/agenci, przegląd/przeglądzie)
oraz ruchome „e” (wątek/wątku). Liczby, identyfikatory i słowa do 2 znaków są
dopasowywane dokładnie albo prefiksowo. Słowo bez trafień zastępują najbliższe
słowa ze słownika indeksu (podobieństwo trigramów). Ranking: najpierw liczba
pokrytych słów zapytania w pliku, potem bm25 z wagami kolumn
(tytuł > opis > nazwa pliku i nagłówek > treść).
"""

import argparse
import os
import re
import sqlite3
import sys
import unicodedata

WERSJA_SCHEMATU = "5"
ID_APLIKACJI = 0x537A756B  # PRAGMA application_id: znacznik pliku indeksu tego skryptu
# tabele indeksu (fts_* to tabele pomocnicze FTS5); tylko te skrypt usuwa i tworzy
WLASNE_TABELE = ("fts", "fts_data", "fts_idx", "fts_content", "fts_docsize", "fts_config",
                 "sekcje", "pliki", "meta")
DOMYSLNY_LIMIT = 8
MAKS_WYJSCIE = 9000
MAKS_ZAPYTANIE = 500  # znaków zapytania
MAKS_TERMINOW = 16
MAKS_SEKCJA = 2500  # dłuższe sekcje dzielone na kawałki po akapitach
WAGI = (2.0, 10.0, 5.0, 3.0, 1.0)  # nazwa, tytul, opis, naglowek, tresc
WAGA_STANU = 0.6  # stan-biezacy.md bot i tak czyta na starcie; szukanie ma prowadzić do szczegółów

# ---------------------------------------------------------------- normalizacja

_SPECJALNE = {"ł": "l", "đ": "d", "ø": "o", "ß": "s", "æ": "a", "œ": "o", "ı": "i", "ŀ": "l"}
_TABLICA = {}
_ZNANE = set()


def _zloz_znak(c):
    m = c.lower()
    if len(m) != 1:
        m = c
    if m in _SPECJALNE:
        return _SPECJALNE[m]
    d = unicodedata.normalize("NFD", m)
    if len(d) > 1 and not unicodedata.combining(d[0]) and all(unicodedata.combining(x) for x in d[1:]):
        return d[0]
    return m


def normalizuj(s):
    """Małe litery bez diakrytyków; zawsze ta sama długość co wejście (1 znak -> 1 znak),
    więc pozycje w tekście znormalizowanym odpowiadają pozycjom w oryginale."""
    nowe = set(s) - _ZNANE
    for c in nowe:
        z = _zloz_znak(c)
        if z != c:
            _TABLICA[ord(c)] = z
        _ZNANE.add(c)
    return s.translate(_TABLICA)


# ------------------------------------------------------------ polska odmiana

KONCOWKI = set("""
a e i o u y
ow om em ach ami owie owi ie iu ia io ii
ego emu ej ym ych ymi im ich imi iego iemu iej
owy owa owe owego owemu owej owym owych owymi
ac ec ic yc uc
uje ujesz ujemy ujecie uja ujac ujacy ujaca ujace ujacych
owac ywac iwac
al ala alo ali aly alem alam
il ila ilo ili ily ilem ilam
yl yla ylo yli yly ylem
el ela elo eli ely elem
owal owala owalo owali owaly owalem
esz emy ecie isz imy icie
any ana ane ani anych anym anej anego
ony ona one eni onych onym onej onego
anie ania aniu aniem aniach aniami
enie enia eniu eniem eniach eniami
owanie owania owaniu owaniem owaniach owaniami
cie cia ciu ciem
osc osci
acy aca ace acych acego acej
""".split())
# temat w formie odmienionej -> temat podstawowy (wymiany spółgłosek)
WYMIANY_WSTECZ = [("dzie", "d"), ("dzi", "d"), ("cie", "t"), ("ci", "t"), ("rze", "r"),
                  ("rzy", "r"), ("ce", "k"), ("cy", "k"), ("dze", "g"), ("dzy", "g"),
                  ("sze", "ch"), ("si", "ch")]
# temat podstawowy -> formy z wymianą
WYMIANY_W_PRZOD = [("t", ("cie", "ci")), ("d", ("dzie", "dzi")), ("r", ("rze", "rzy")),
                   ("k", ("ce", "cy")), ("g", ("dze", "dzy")), ("ch", ("sze", "si"))]
SAMOGLOSKI = set("aeiouy")
MIN_PREFIKS = 5  # tematy od tej długości dopasowujemy prefiksowo

STOP = set("""
a aby ach ale albo az bardzo bez bo by byc byl byla byli bylo byly beda bede ci co coz czy czyli
czym czego dla do gdy gdzie go i ich ile im ja jak jaka jakas jaki jakie jakim jako je jego jej jemu
jest jestem jeszcze jesli juz kiedy kto ktora ktore ktorego ktorej ktory ktorych ktorym ktorzy ku
lub ma maja mam mamy mi mnie moj moze my na nad nam nas nasz nasze nie niech niz no o od oraz po
pod podczas przed przez przy sa sie swoj ta tak takze tam te tego tej ten tez to tu tutaj ty tylko
tym u w we wiec z za ze zeby
""".split())

SLOWO_RE = re.compile(r"[^\\W_]+")


class Termin:
    """Jedno słowo albo fraza zapytania: lista atomów FTS5 i wzorzec do fragmentów."""

    def __init__(self, etykieta):
        self.etykieta = etykieta
        self.dokladne = set()   # pełne tokeny
        self.prefiksy = set()   # tematy z dopasowaniem prefiksowym
        self.fraza = None       # (tokeny, czy_prefiks_ostatniego)
        self.slowo = None       # znormalizowane słowo (do przybliżeń)
        self.przyblizone = None

    def wyrazenie(self):
        atomy = []
        if self.fraza:
            tokeny, pref = self.fraza
            atomy.append('"%s"%s' % (" ".join(tokeny), " *" if pref else ""))
        atomy += ['"%s"' % t for t in sorted(self.dokladne)]
        atomy += ['"%s" *' % p for p in sorted(self.prefiksy)]
        if not atomy:
            return None
        return "(" + " OR ".join(atomy) + ")"

    def wzorzec(self):
        czesci = []
        if self.fraza:
            tokeny, pref = self.fraza
            w = r"[\\W_]+".join(re.escape(t) for t in tokeny)
            czesci.append(w + (r"\\w*" if pref else r"(?![^\\W_])"))
        if self.dokladne:
            czesci.append("(?:%s)(?![^\\\\W_])" % "|".join(re.escape(t) for t in sorted(self.dokladne, key=len, reverse=True)))
        if self.prefiksy:
            czesci.append("(?:%s)[^\\\\W_]*" % "|".join(re.escape(t) for t in sorted(self.prefiksy, key=len, reverse=True)))
        if not czesci:
            return None
        return re.compile(r"(?<![^\\W_])(?:%s)" % "|".join(czesci))


def _slownik_z_koncowkami(db, temat):
    """Tokeny ze słownika indeksu: temat + znana końcówka (dla krótkich tematów)."""
    wynik = set()
    try:
        for (t,) in db.execute("SELECT term FROM temp.slownik WHERE term >= ? AND term < ?",
                               (temat, temat + "\\U0010ffff")):
            if t[len(temat):] in KONCOWKI:
                wynik.add(t)
    except sqlite3.Error:
        pass
    return wynik


def tematy(w):
    """Kandydaci na temat słowa w (już znormalizowanego).
    Zwraca (tematy, bazy): bazy to formy, od których warto tworzyć wymiany spółgłosek."""
    t, bazy = {w}, set()
    if w[-1] not in SAMOGLOSKI:
        bazy.add(w)
    for k in KONCOWKI:
        if w.endswith(k) and len(w) - len(k) >= 3:
            t.add(w[: -len(k)])
            if len(k) == 1:
                bazy.add(w[:-1])  # bota -> bot -> bocie
    for ogon, baza in WYMIANY_WSTECZ:
        if w.endswith(ogon) and len(w) - len(ogon) >= 2 and len(w) - len(ogon) + len(baza) >= 3:
            t.add(w[: -len(ogon)] + baza)
            bazy.add(w[: -len(ogon)] + baza)
    # ruchome e: wątek -> wątk(u), koniec -> końc(a); tylko dla formy podstawowej
    if len(w) >= 4 and w[-2] == "e" and w[-1] in "kc" and w[-3] not in SAMOGLOSKI:
        t.add(w[:-2] + w[-1])
    # i odwrotnie: wątk(u) -> wątek
    for s in list(t):
        if s != w and len(s) >= 3 and s[-1] == "k" and s[-2] not in SAMOGLOSKI and w.startswith(s):
            t.add(s[:-1] + "ek")
    return t, bazy


def rozwin_slowo(db, w, etykieta):
    term = Termin(etykieta)
    term.slowo = w
    term.dokladne.add(w)
    if any(c.isdigit() for c in w):
        if len(w) >= 4:
            term.prefiksy.add(w)
        return term
    if len(w) <= 2:
        return term
    if len(w) >= 4:
        term.prefiksy.add(w)
    else:
        term.dokladne |= _slownik_z_koncowkami(db, w)
    ts, bazy = tematy(w)
    for s in ts:
        if len(s) >= MIN_PREFIKS:
            term.prefiksy.add(s)
        elif len(s) >= 3:
            term.dokladne |= _slownik_z_koncowkami(db, s)
    for s in bazy:
        for kon, formy in WYMIANY_W_PRZOD:
            if s.endswith(kon) and len(s) > len(kon) + 1:
                for f in formy:
                    term.dokladne.add(s[: -len(kon)] + f)
    # usuń prefiksy pokryte krótszymi prefiksami
    pref = sorted(term.prefiksy, key=len)
    zostaw = []
    for p in pref:
        if not any(p.startswith(q) for q in zostaw):
            zostaw.append(p)
    term.prefiksy = set(zostaw)
    term.dokladne = {d for d in term.dokladne if not any(d.startswith(q) for q in zostaw)}
    return term


def parsuj_zapytanie(db, tekst):
    terminy = []
    for fraza in re.findall(r'"([^"]+)"', tekst):
        tok = SLOWO_RE.findall(normalizuj(fraza))
        if tok:
            t = Termin('"%s"' % fraza.strip())
            t.fraza = (tok, False)
            terminy.append(t)
    reszta = re.sub(r'"[^"]*"', " ", tekst)
    surowe = []
    for kawalek in reszta.split():
        czesci = SLOWO_RE.findall(normalizuj(kawalek))
        if not czesci:
            continue
        etykieta = kawalek.strip(".,;:!?()[]{}'\`")
        if len(czesci) == 2 and czesci[1].isalpha() and len(czesci[1]) <= 3 and czesci[1] in KONCOWKI \\
                and not czesci[0].isdigit() and len(czesci[0]) <= 5:
            czesci = czesci[:1]  # PR-y, ROG-u, SHA-a
        surowe.append((etykieta, czesci))
    bez_stop = [(e, c) for e, c in surowe if not (len(c) == 1 and c[0] in STOP)]
    if bez_stop or terminy:
        surowe = bez_stop
    for etykieta, czesci in surowe:
        if len(czesci) == 1:
            terminy.append(rozwin_slowo(db, czesci[0], etykieta))
        else:
            t = Termin(etykieta)
            t.fraza = (czesci, len(czesci[-1]) >= 3)
            terminy.append(t)
    # usuń powtórzone słowa
    widziane, wynik = set(), []
    for t in terminy:
        klucz = t.wyrazenie()
        if klucz and klucz not in widziane:
            widziane.add(klucz)
            wynik.append(t)
    return wynik


def _trigramy(s):
    s = "  %s " % s
    return {s[i:i + 3] for i in range(len(s) - 2)}


def przybliz(db, term, cache):
    """Słowo bez trafień: weź najbliższe tokeny ze słownika (trigramy)."""
    w = term.slowo
    if not w or len(w) < 4 or any(c.isdigit() for c in w):
        return False
    if "vocab" not in cache:
        try:
            cache["vocab"] = [r[0] for r in db.execute("SELECT term FROM temp.slownik")]
        except sqlite3.Error:
            cache["vocab"] = []
    tw = _trigramy(w)
    oceny = []
    for t in cache["vocab"]:
        if abs(len(t) - len(w)) > 4 or t.isdigit():
            continue
        tt = _trigramy(t)
        pod = len(tw & tt) / len(tw | tt)
        if w[:5] in t or t[:5] in w:
            pod += 0.1
        if pod >= 0.4:
            oceny.append((pod, t))
    oceny.sort(reverse=True)
    if not oceny:
        return False
    term.dokladne = {t for _, t in oceny[:4]}
    term.prefiksy = set()
    term.przyblizone = [t for _, t in oceny[:4]]
    return True


# -------------------------------------------------------------- parsowanie .md

FM_KLUCZ = re.compile(r"^([A-Za-z_][\\w-]*)\\s*:\\s*(.*)$")
NAGLOWEK = re.compile(r"^(#{1,6})[ \\t]+(.*?)[ \\t]*#*[ \\t]*$")
OGRODZENIE = re.compile(r"(\`{3,}|~{3,})")
DATA_Z_NAZWY = re.compile(r"^(\\d{4}-\\d{2}-\\d{2})")


def _bez_cudzyslowow(v):
    v = v.strip()
    if len(v) >= 2 and v[0] == v[-1] and v[0] in "\\"'":
        v = v[1:-1]
    return v


def parsuj_wpis(tekst, nazwa):
    """Zwraca (tytul, data, opis, sekcje); sekcja = (linia, naglowek, tresc)."""
    linie = tekst.replace("\\r\\n", "\\n").replace("\\r", "\\n").split("\\n")
    fm, start = {}, 0
    if linie and linie[0].strip() == "---":
        for i in range(1, min(len(linie), 200)):
            if linie[i].strip() in ("---", "..."):
                ostatni = None
                for l in linie[1:i]:
                    m = FM_KLUCZ.match(l)
                    if m and not l[:1].isspace():
                        ostatni = m.group(1).lower()
                        fm[ostatni] = m.group(2)
                    elif ostatni and l[:1].isspace() and fm.get(ostatni, "").strip() in ("", ">", "|", ">-", "|-"):
                        fm[ostatni + "\\0"] = (fm.get(ostatni + "\\0", "") + " " + l.strip()).strip()
                for k in list(fm):
                    if k.endswith("\\0"):
                        fm[k[:-1]] = fm.pop(k)
                start = i + 1
                break
    tytul = _bez_cudzyslowow(fm.get("tytul", "") or fm.get("title", ""))
    opis = _bez_cudzyslowow(fm.get("opis", "") or fm.get("description", ""))
    data = _bez_cudzyslowow(fm.get("data", "") or fm.get("date", ""))
    if not data:
        m = DATA_Z_NAZWY.match(nazwa)
        data = m.group(1) if m else ""

    sekcje = []
    stos = []  # (poziom, tekst nagłówka)
    # linia: wiersz nagłówka sekcji; pierwsza: wiersz pierwszej linii jej treści
    biezacy = {"linia": start + 1, "pierwsza": start + 1, "poziom": 0, "nagl": "", "linie": []}
    w_kodzie = None

    def zamknij(b, nastepny_poziom):
        tresc = "\\n".join(b["linie"]).strip("\\n")
        if not tresc.strip():
            # sam nagłówek zostaje, chyba że jego tekst niesie ścieżka podsekcji
            if b["nagl"] and not (nastepny_poziom and nastepny_poziom > b["poziom"]):
                sekcje.append((b["linia"], b["nagl"], ""))
            return
        if len(tresc) <= MAKS_SEKCJA:
            sekcje.append((b["linia"], b["nagl"], tresc))
            return
        # długie sekcje: kawałki po akapitach; bardzo długie wiersze dzielone po spacjach
        wiersze = []
        for nr, l in enumerate(b["linie"], start=b["pierwsza"]):
            while len(l) > MAKS_SEKCJA:
                ciecie = l.rfind(" ", MAKS_SEKCJA // 2, MAKS_SEKCJA)
                ciecie = ciecie if ciecie > 0 else MAKS_SEKCJA
                wiersze.append((nr, l[:ciecie]))
                l = l[ciecie:]
            wiersze.append((nr, l))
        kaw, kaw_linia, dl = [], b["linia"], 0
        for nr, l in wiersze:
            if kaw and (dl >= MAKS_SEKCJA * 0.6 and not l.strip() or dl >= MAKS_SEKCJA * 1.5):
                sekcje.append((kaw_linia, b["nagl"], "\\n".join(kaw).strip("\\n")))
                kaw, kaw_linia, dl = [], None, 0
            if not kaw and not l.strip():
                continue  # kolejny kawałek zaczyna się od pierwszego niepustego wiersza
            if kaw_linia is None:
                kaw_linia = nr
            kaw.append(l)
            dl += len(l) + 1
        if kaw:
            sekcje.append((kaw_linia, b["nagl"], "\\n".join(kaw).strip("\\n")))

    for nr, l in enumerate(linie[start:], start=start + 1):
        s = l.strip()
        if w_kodzie:
            # blok zamyka ten sam znak powtórzony co najmniej tyle razy, bez innych znaków
            if len(s) >= len(w_kodzie) and s == w_kodzie[0] * len(s):
                w_kodzie = None
            biezacy["linie"].append(l)
            continue
        m = OGRODZENIE.match(s)
        if m:
            w_kodzie = m.group(1)
            biezacy["linie"].append(l)
            continue
        m = NAGLOWEK.match(l)
        if m:
            poziom, txt = len(m.group(1)), m.group(2).strip()
            zamknij(biezacy, poziom)
            while stos and stos[-1][0] >= poziom:
                stos.pop()
            stos.append((poziom, txt))
            # tytuł H1 równy tytułowi wpisu nie wnosi nic do ścieżki nagłówków
            sciezka = [t for p, t in stos if not (p == 1 and len(stos) > 1)]
            biezacy = {"linia": nr, "pierwsza": nr + 1, "poziom": poziom, "nagl": " › ".join(sciezka), "linie": []}
            continue
        biezacy["linie"].append(l)
    zamknij(biezacy, None)
    if not tytul:
        for _, n, _t in sekcje:
            if n:
                tytul = n.split(" › ")[0]
                break
        tytul = tytul or nazwa
    if not sekcje:
        sekcje.append((start + 1, "", ""))
    return tytul, data, opis, sekcje


# --------------------------------------------------------------------- indeks

SCHEMAT = """
CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE pliki(id INTEGER PRIMARY KEY, sciezka TEXT UNIQUE, mtime_ns INTEGER, rozmiar INTEGER,
                   ctime_ns INTEGER, inode INTEGER, tytul TEXT, data TEXT, opis TEXT, blad TEXT);
CREATE TABLE sekcje(id INTEGER PRIMARY KEY, plik INTEGER, linia INTEGER, naglowek TEXT, tresc TEXT);
CREATE INDEX sekcje_plik ON sekcje(plik);
CREATE VIRTUAL TABLE fts USING fts5(nazwa, tytul, opis, naglowek, tresc,
                                    tokenize='unicode61 remove_diacritics 0');
"""


def _blad_blokady(e):
    m = str(e).lower()
    return any(x in m for x in ("locked", "busy", "unable to open", "readonly", "read-only", "disk i/o", "permission"))


def skanuj(katalog_pamieci):
    pliki = {}
    for korzen, katalogi, nazwy in os.walk(katalog_pamieci):
        katalogi[:] = sorted(d for d in katalogi if not d.startswith("."))
        for n in nazwy:
            if n.startswith(".") or not n.endswith(".md"):
                continue
            p = os.path.join(korzen, n)
            try:
                st = os.stat(p)
            except OSError:
                continue
            # ctime i i-węzeł łapią też edycję z zachowanym rozmiarem i mtime
            pliki[os.path.relpath(p, katalog_pamieci)] = (st.st_mtime_ns, st.st_size, st.st_ctime_ns, st.st_ino)
    return pliki


def _schemat_ok(db):
    try:
        r = db.execute("SELECT v FROM meta WHERE k='wersja'").fetchone()
        return r is not None and r[0] == WERSJA_SCHEMATU
    except sqlite3.OperationalError as e:
        if _blad_blokady(e):
            raise
        return False


def _wlasny(db):
    """Czy otwarta baza to indeks tego skryptu (albo pusta baza, w której można go założyć).
    Starsze indeksy nie miały znacznika, więc wystarczy, że zawierają tylko nasze tabele."""
    if db.execute("PRAGMA application_id").fetchone()[0] == ID_APLIKACJI:
        return True
    nazwy = {n for (n,) in db.execute("SELECT name FROM sqlite_master") if not n.startswith("sqlite_")}
    nazwy.discard("sekcje_plik")
    return db.execute("PRAGMA application_id").fetchone()[0] == 0 and nazwy <= set(WLASNE_TABELE)


def _naglowek_wlasny(sciezka):
    """Plik, którego SQLite nie potrafi otworzyć, kasujemy tylko, gdy jest pusty albo ma nasz znacznik."""
    try:
        with open(sciezka, "rb") as f:
            n = f.read(100)
    except OSError:
        return False
    return not n or (n.startswith(b"SQLite format 3\\x00") and len(n) >= 72
                     and int.from_bytes(n[68:72], "big") == ID_APLIKACJI)


def _utworz_schemat(db, wymus=False):
    db.execute("BEGIN IMMEDIATE")
    try:
        if wymus or not _schemat_ok(db):  # ktoś inny mógł zdążyć
            for nazwa in WLASNE_TABELE:
                db.execute('DROP TABLE IF EXISTS "%s"' % nazwa)
            for polecenie in SCHEMAT.strip().split(";"):
                if polecenie.strip():
                    db.execute(polecenie)
            db.execute("INSERT INTO meta VALUES ('wersja', ?)", (WERSJA_SCHEMATU,))
            db.execute("PRAGMA application_id = %d" % ID_APLIKACJI)
        db.execute("COMMIT")
    except BaseException:
        db.execute("ROLLBACK")
        raise


def _dodaj_plik(db, katalog_pamieci, sciezka, sygnatura, ostrzezenia):
    blad = None
    try:
        with open(os.path.join(katalog_pamieci, sciezka), "rb") as f:
            surowe = f.read()
        tekst = surowe.decode("utf-8", errors="replace").lstrip("\\ufeff").replace("\\x00", "")
        tytul, data, opis, sekcje = parsuj_wpis(tekst, os.path.basename(sciezka))
    except Exception as e:  # uszkodzony lub nieczytelny plik: zapamiętaj go, ale bez treści
        blad = "%s: %s" % (type(e).__name__, e)
        ostrzezenia.append("nie udało się odczytać %s (%s)" % (sciezka, blad))
        tytul, data, opis, sekcje = os.path.basename(sciezka), "", "", [(1, "", "")]
        sygnatura = (-1,) + tuple(sygnatura[1:])  # spróbuj ponownie przy następnym wywołaniu
    cur = db.execute("INSERT INTO pliki(sciezka, mtime_ns, rozmiar, ctime_ns, inode, tytul, data, opis, blad) "
                     "VALUES (?,?,?,?,?,?,?,?,?)", (sciezka,) + tuple(sygnatura) + (tytul, data, opis, blad))
    pid = cur.lastrowid
    nazwa = normalizuj(re.sub(r"\\.md$", "", os.path.basename(sciezka)))
    nt, no = normalizuj(tytul), normalizuj(opis)
    for linia, nagl, tresc in sekcje:
        sid = db.execute("INSERT INTO sekcje(plik, linia, naglowek, tresc) VALUES (?,?,?,?)",
                         (pid, linia, nagl, tresc)).lastrowid
        db.execute("INSERT INTO fts(rowid, nazwa, tytul, opis, naglowek, tresc) VALUES (?,?,?,?,?,?)",
                   (sid, nazwa, nt, no, normalizuj(nagl), normalizuj(tresc)))


def _usun_plik(db, pid):
    for (sid,) in db.execute("SELECT id FROM sekcje WHERE plik=?", (pid,)).fetchall():
        db.execute("DELETE FROM fts WHERE rowid=?", (sid,))
    db.execute("DELETE FROM sekcje WHERE plik=?", (pid,))
    db.execute("DELETE FROM pliki WHERE id=?", (pid,))


def _roznice(db, na_dysku):
    w_indeksie = {s: (pid, (m, r, c, i)) for pid, s, m, r, c, i in
                  db.execute("SELECT id, sciezka, mtime_ns, rozmiar, ctime_ns, inode FROM pliki")}
    do_usuniecia = [v[0] for s, v in w_indeksie.items() if s not in na_dysku or v[1] != na_dysku[s]]
    do_dodania = [s for s, v in na_dysku.items() if s not in w_indeksie or w_indeksie[s][1] != v]
    return do_usuniecia, do_dodania


def aktualizuj(db, katalog_pamieci, ostrzezenia):
    usun, dodaj = _roznice(db, skanuj(katalog_pamieci))
    if not usun and not dodaj:
        return
    db.execute("BEGIN IMMEDIATE")
    try:
        # ponownie, już pod blokadą zapisu: inny proces mógł w tym czasie zaindeksować nowsze pliki
        na_dysku = skanuj(katalog_pamieci)
        usun, dodaj = _roznice(db, na_dysku)
        for pid in usun:
            _usun_plik(db, pid)
        for s in sorted(dodaj):
            _dodaj_plik(db, katalog_pamieci, s, na_dysku[s], ostrzezenia)
        db.execute("COMMIT")
    except BaseException:
        try:
            db.execute("ROLLBACK")
        except sqlite3.Error:
            pass
        raise


def _polacz(sciezka):
    db = sqlite3.connect(sciezka, timeout=3, isolation_level=None)
    db.execute("PRAGMA busy_timeout=3000")
    return db


def _przygotuj(db, katalog_pamieci, ostrzezenia, przebuduj=False):
    """Uaktualnia indeks; gdy jego tabele są uszkodzone, odbudowuje je w jednej transakcji."""
    for proba in range(2):
        try:
            if przebuduj or not _schemat_ok(db):
                _utworz_schemat(db, przebuduj)
            aktualizuj(db, katalog_pamieci, ostrzezenia)
            db.execute("CREATE VIRTUAL TABLE IF NOT EXISTS temp.slownik USING fts5vocab(main, fts, row)")
            db.execute("SELECT count(*) FROM pliki").fetchone()
            db.execute("SELECT term FROM temp.slownik LIMIT 1").fetchall()
            db.execute("SELECT rowid FROM fts WHERE fts MATCH 'a' LIMIT 1").fetchall()
            return
        except sqlite3.DatabaseError as e:
            if proba == 1 or _blad_blokady(e):
                raise
            ostrzezenia.append("indeks uszkodzony (%s); buduję od nowa" % e)
            db.execute("DROP TABLE IF EXISTS temp.slownik")
            przebuduj = True


def otworz_indeks(sciezka_indeksu, katalog_pamieci, przebuduj, ostrzezenia):
    """Zwraca połączenie z aktualnym indeksem; w razie kłopotów indeks w pamięci.
    Pliku, który nie jest indeksem tego skryptu, nie zmienia ani nie kasuje."""
    for proba in range(2):
        if os.path.islink(sciezka_indeksu):
            ostrzezenia.append("indeks %s jest dowiązaniem; nie ruszam go, używam indeksu w pamięci" % sciezka_indeksu)
            break
        db = None
        try:
            db = _polacz(sciezka_indeksu)
            if not _wlasny(db):
                db.close()
                ostrzezenia.append("plik %s nie jest indeksem szukaj.py; nie ruszam go, używam indeksu w pamięci"
                                   % sciezka_indeksu)
                break
            _przygotuj(db, katalog_pamieci, ostrzezenia, przebuduj)
            return db
        except sqlite3.DatabaseError as e:
            if db is not None:
                try:
                    db.close()
                except sqlite3.Error:
                    pass
            if _blad_blokady(e) or proba == 1 or not _naglowek_wlasny(sciezka_indeksu):
                ostrzezenia.append("indeks %s niedostępny (%s); używam indeksu w pamięci" % (sciezka_indeksu, e))
                break
            # nasz plik, którego SQLite nie potrafi otworzyć: skasuj i zbuduj od nowa
            ostrzezenia.append("indeks uszkodzony (%s); buduję od nowa" % e)
            for koncowka in ("", "-journal", "-wal", "-shm"):
                try:
                    os.remove(sciezka_indeksu + koncowka)
                except FileNotFoundError:
                    pass
                except OSError as e2:
                    ostrzezenia.append("nie mogę usunąć %s (%s)" % (sciezka_indeksu + koncowka, e2))
    db = _polacz(":memory:")
    _przygotuj(db, katalog_pamieci, ostrzezenia)
    return db


# ------------------------------------------------------------------ szukanie

def szukaj(db, terminy, limit):
    cache = {}
    zbiory, w_tresci = [], []
    for t in terminy:
        wyr = t.wyrazenie()
        trafione = set()
        if wyr:
            trafione = {r[0] for r in db.execute("SELECT rowid FROM fts WHERE fts MATCH ?", (wyr,))}
        if not trafione and przybliz(db, t, cache):
            trafione = {r[0] for r in db.execute("SELECT rowid FROM fts WHERE fts MATCH ?", (t.wyrazenie(),))}
        zbiory.append(trafione)
        w_tresci.append({r[0] for r in db.execute(
            "SELECT rowid FROM fts WHERE fts MATCH ?", ("{naglowek tresc} : " + t.wyrazenie(),))} if trafione else set())
    aktywne = [t.wyrazenie() for t, z in zip(terminy, zbiory) if z]
    if not aktywne:
        return [], zbiory
    wyr = " OR ".join(aktywne)
    wiersze = db.execute(
        "SELECT s.id, s.plik, bm25(fts, %s) * (CASE WHEN p.sciezka = 'stan-biezacy.md' THEN ? ELSE 1 END) "
        "FROM fts JOIN sekcje s ON s.id = fts.rowid JOIN pliki p ON p.id = s.plik "
        "WHERE fts MATCH ? ORDER BY 3" % ", ".join(map(str, WAGI)), (WAGA_STANU, wyr)).fetchall()
    pliki = {}
    for sid, pid, ocena in wiersze:
        pokrycie = frozenset(i for i, z in enumerate(zbiory) if sid in z)
        w_sekcji = sum(1 for z in w_tresci if sid in z)
        d = pliki.setdefault(pid, {"pokrycie": set(), "sekcje": []})
        d["pokrycie"] |= pokrycie
        d["sekcje"].append((-w_sekcji, ocena, sid, pokrycie))
    wynik = []
    for pid, d in pliki.items():
        d["sekcje"].sort()
        naj = min(d["sekcje"], key=lambda x: x[1])  # najlepsze bm25 w pliku
        wynik.append(((-len(d["pokrycie"]), naj[1]), pid, d))
    wynik.sort(key=lambda x: x[0])
    return [(pid, d) for _, pid, d in wynik[:limit]], zbiory


def fragment(tekst, wzorce, dlugosc=260):
    norm = normalizuj(tekst)
    trafienia = []  # (start, koniec, nr terminu)
    for i, w in enumerate(wzorce):
        if w is None:
            continue
        for m in w.finditer(norm):
            if m.end() > m.start():
                trafienia.append((m.start(), m.end(), i))
    trafienia.sort()
    if not trafienia:
        start, koniec = 0, min(len(tekst), dlugosc)
    else:
        # okno przesuwane po trafieniach: najwięcej różnych słów zapytania na odcinku
        najlepszy, licz, j = None, {}, 0
        for a, _b, i in trafienia:
            while j < len(trafienia) and trafienia[j][0] < a + dlugosc - 60:
                licz[trafienia[j][2]] = licz.get(trafienia[j][2], 0) + 1
                j += 1
            if najlepszy is None or len(licz) > najlepszy[0]:
                najlepszy = (len(licz), a)
            licz[i] -= 1
            if not licz[i]:
                del licz[i]
        start = max(0, najlepszy[1] - 60)
        koniec = min(len(tekst), start + dlugosc)
    # wyrównaj do granic słów
    if start > 0:
        sp = tekst.rfind(" ", max(0, start - 20), start)
        start = sp + 1 if sp >= 0 else start
    if koniec < len(tekst):
        sp = tekst.find(" ", koniec, koniec + 20)
        koniec = sp if sp >= 0 else koniec
    wynik, poz = [], start
    for s, e, _i in trafienia:
        if s < poz or s < start or e > koniec:
            continue
        wynik.append(tekst[poz:s])
        wynik.append("«" + tekst[s:e] + "»")
        poz = e
    wynik.append(tekst[poz:koniec])
    txt = re.sub(r"\\s+", " ", "".join(wynik)).strip()
    return ("…" if start > 0 else "") + txt + ("…" if koniec < len(tekst) else "")


def ogranicz(tekst):
    """Przycina wyjście do MAKS_WYJSCIE znaków, najlepiej na końcu wiersza."""
    if len(tekst) <= MAKS_WYJSCIE:
        return tekst
    dopisek = "\\n(ucięto; zawęź zapytanie albo zmniejsz -n)"
    tekst = tekst[:MAKS_WYJSCIE - len(dopisek)]
    return (tekst.rsplit("\\n", 1)[0] if "\\n" in tekst else tekst) + dopisek


def skroc(s, n):
    s = re.sub(r"\\s+", " ", s or "").strip()
    return s if len(s) <= n else s[: n - 1].rstrip() + "…"


def formatuj(db, wyniki, zbiory, terminy, katalog_bota, katalog_pamieci, pokaz_szczegoly):
    out = []
    etykiety = []
    for t, z in zip(terminy, zbiory):
        e = skroc(t.etykieta, 60)
        if t.przyblizone:
            e += "≈" + "/".join(t.przyblizone[:3])
        if not z:
            e += " (brak)"
        etykiety.append(e)
    out.append("Szukano: %s" % ", ".join(etykiety))
    if pokaz_szczegoly:
        for t in terminy:
            out.append("  %s → %s" % (t.etykieta, t.wyrazenie()))
    if not wyniki:
        out.append("Brak trafień.")
        return "\\n".join(out)
    wzorce = [t.wzorzec() for t in terminy]
    n_term = len([z for z in zbiory if z])
    try:
        cwd = os.getcwd()
    except OSError:
        cwd = None
    for nr, (pid, d) in enumerate(wyniki, 1):
        sciezka, tytul, data, opis, blad = db.execute(
            "SELECT sciezka, tytul, data, opis, blad FROM pliki WHERE id=?", (pid,)).fetchone()
        pelna = os.path.join(katalog_pamieci, sciezka)
        if cwd and os.path.realpath(katalog_bota) == os.path.realpath(cwd):
            pokaz = os.path.relpath(pelna, katalog_bota)
        else:
            pokaz = pelna
        _k, _o, sid, pokr = d["sekcje"][0]
        linia, nagl, tresc = db.execute("SELECT linia, naglowek, tresc FROM sekcje WHERE id=?", (sid,)).fetchone()
        brak = [terminy[i].etykieta for i, z in enumerate(zbiory) if z and i not in d["pokrycie"]]
        pok = "wszystkie słowa" if not brak else "bez: " + ", ".join(brak)
        if n_term <= 1:
            pok = ""
        glowa = "%d. %s:%d · %s" % (nr, pokaz, linia, data or "bez daty")
        if pok:
            glowa += " · " + pok
        out.append(glowa)
        out.append("   " + skroc(tytul, 140) + (" — " + skroc(opis, 220) if opis else ""))
        if blad:
            out.append("   (plik nieczytelny: %s)" % skroc(blad, 100))
        if nagl:
            out.append("   § " + skroc(nagl, 120))
        if tresc.strip():
            out.append("   " + fragment(tresc, wzorce))
        inne = []
        for _k2, _o2, sid2, _p2 in d["sekcje"][1:4]:
            l2, n2 = db.execute("SELECT linia, naglowek FROM sekcje WHERE id=?", (sid2,)).fetchone()
            inne.append("%s (l. %d)" % (skroc(n2, 50) or "początek", l2))
        if inne:
            reszta = len(d["sekcje"]) - 1 - len(inne)
            out.append("   też: " + "; ".join(inne) + (" i %d innych" % reszta if reszta > 0 else ""))
    return "\\n".join(out)


def main(argv=None):
    for strumien in (sys.stdout, sys.stderr):
        try:
            strumien.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass
    skrypt = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser(description="Szukaj we wpisach pamiec/ bota (FTS5, polska odmiana bez słownika).")
    ap.add_argument("zapytanie", nargs="*", help='słowa; fraza dokładna w cudzysłowie: \\'"stan bieżący"\\'')
    ap.add_argument("-n", "--limit", type=int, default=DOMYSLNY_LIMIT, help="liczba wyników (domyślnie 8)")
    ap.add_argument("--przebuduj", action="store_true", help="zbuduj indeks od zera")
    ap.add_argument("--katalog", default=os.path.dirname(skrypt), help="katalog bota (domyślnie rodzic narzedzia/)")
    ap.add_argument("--indeks", help="plik indeksu (domyślnie <katalog>/pamiec/.indeks.sqlite)")
    ap.add_argument("--szczegoly", action="store_true", help="pokaż rozwinięcie słów zapytania")
    a = ap.parse_args(argv)

    katalog_bota = os.path.abspath(a.katalog)
    katalog_pamieci = os.path.join(katalog_bota, "pamiec")
    if not os.path.isdir(katalog_pamieci):
        print(ogranicz("Brak katalogu %s" % katalog_pamieci), file=sys.stderr)
        return 2
    sciezka_indeksu = os.path.abspath(a.indeks) if a.indeks else os.path.join(katalog_pamieci, ".indeks.sqlite")
    ostrzezenia = []
    db = otworz_indeks(sciezka_indeksu, katalog_pamieci, a.przebuduj, ostrzezenia)
    tekst = " ".join(a.zapytanie).strip()
    if len(tekst) > MAKS_ZAPYTANIE:
        tekst = tekst[:MAKS_ZAPYTANIE]
        ostrzezenia.append("zapytanie ucięte do %d znaków" % MAKS_ZAPYTANIE)
    # jedna transakcja odczytu: równoległe odświeżenie indeksu nie zmieni danych w trakcie szukania
    db.execute("BEGIN")
    if not tekst:
        n = db.execute("SELECT count(*) FROM pliki").fetchone()[0]
        wynik = "Indeks aktualny: %d plików. Podaj słowa zapytania." % n
    else:
        terminy = parsuj_zapytanie(db, tekst)
        if len(terminy) > MAKS_TERMINOW:
            ostrzezenia.append("użyto pierwszych %d z %d słów zapytania" % (MAKS_TERMINOW, len(terminy)))
            terminy = terminy[:MAKS_TERMINOW]
        if not terminy:
            wynik = "Puste zapytanie."
        else:
            wyniki, zbiory = szukaj(db, terminy, max(1, a.limit))
            wynik = formatuj(db, wyniki, zbiory, terminy, katalog_bota, katalog_pamieci, a.szczegoly)
    db.execute("COMMIT")
    print(ogranicz(wynik))
    if ostrzezenia:
        print(ogranicz("\\n".join("uwaga: " + o for o in ostrzezenia)), file=sys.stderr)
    db.close()
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:
        print(ogranicz("błąd: %s: %s" % (type(e).__name__, e)), file=sys.stderr)
        sys.exit(1)
`;
