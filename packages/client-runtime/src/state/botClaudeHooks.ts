/**
 * Claude Code hooks Add bot writes for every bot, whatever its provider: after a compaction they
 * give the bot its `pamiec/stan-biezacy.md` again. Each constant is its file's exact contents: when
 * pasting a new version, escape backslashes, backticks and `${`, then update the sums in the test.
 */

export const BOT_CLAUDE_SETTINGS_FILE = ".claude/settings.json";
export const BOT_CLAUDE_MEMORY_HOOK_FILE = ".claude/hooks/pamiec.py";

export const botClaudeSettings = `{
  "autoCompactWindow": 200000,
  "hooks": {
    "SessionStart": [
      {
        "matcher": "startup|clear|compact",
        "hooks": [
          {
            "type": "command",
            "command": "python3 -I \\"$CLAUDE_PROJECT_DIR/.claude/hooks/pamiec.py\\" session-start 2>/dev/null || true",
            "timeout": 10
          }
        ]
      }
    ],
    "PreCompact": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "python3 -I \\"$CLAUDE_PROJECT_DIR/.claude/hooks/pamiec.py\\" pre-compact 2>/dev/null || true",
            "timeout": 10
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "python3 -I \\"$CLAUDE_PROJECT_DIR/.claude/hooks/pamiec.py\\" prompt-submit 2>/dev/null || true",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
`;

export const botClaudeMemoryHook = `#!/usr/bin/env python3
"""Hooki Claude Code przywracające botowi T3 stan z jego pamięci (folder pamiec/).

Tryby (pierwszy argument; bez argumentu decyduje pole hook_event_name):
  session-start  -> treść pamiec/stan-biezacy.md i lista pozostałych wpisów
  pre-compact    -> stała instrukcja dla podsumowania kompakcji
  prompt-submit  -> przypomnienie o zapisie stanu, gdy kontekst przekroczy próg

Zasada nadrzędna: hook nigdy nie blokuje tury ani kompakcji. Każdy błąd kończy
się cichym kodem 0 bez wyjścia. Tylko biblioteka standardowa Pythona 3.
"""

import json
import os
import re
import stat
import sys
import tempfile

PAMIEC = "pamiec"
STAN = "stan-biezacy.md"
# Claude Code tnie wyjście hooka powyżej 10 000 znaków (reszta trafia do pliku,
# a w kontekście zostaje tylko 2 000 znaków podglądu), więc trzymamy się niżej.
# Limit obejmuje końcowy znak nowej linii; znaki liczymy jak JavaScript (UTF-16).
LIMIT_ZNAKOW = 9000
DOMYSLNY_PROG = 130000
KROK = 20000
BLOK_BAJTOW = 256 * 1024
# Dalej wstecz transkryptu nie szukamy pomiaru, żeby hook zmieścił się w czasie.
MAKS_WSTECZ_BAJTOW = 32 * 1024 * 1024


def wypisz(tekst):
    if tekst:
        sys.stdout.buffer.write(tekst.encode("utf-8"))
        sys.stdout.buffer.flush()


def wczytaj_wejscie():
    try:
        dane = json.loads(sys.stdin.buffer.read().decode("utf-8", "replace") or "{}")
        return dane if isinstance(dane, dict) else {}
    except Exception:
        return {}


def katalog_bota(dane):
    kandydaci = [os.environ.get("CLAUDE_PROJECT_DIR"), dane.get("cwd")]
    for k in kandydaci:
        if isinstance(k, str) and k and os.path.isdir(os.path.join(k, PAMIEC)):
            return k
    return None


def czytaj(sciezka):
    with open(sciezka, encoding="utf-8", errors="replace") as f:
        return f.read()


def opis_wpisu(sciezka):
    """Pole \`opis\` z frontmattera (pierwsze ~4 KB pliku)."""
    try:
        with open(sciezka, encoding="utf-8", errors="replace") as f:
            poczatek = f.read(4096)
    except Exception:
        return ""
    linie = poczatek.splitlines()
    if not linie or linie[0].strip() != "---":
        return ""
    for linia in linie[1:]:
        if linia.strip() == "---":
            break
        m = re.match(r"\\s*opis\\s*:\\s*(.*)$", linia)
        if m:
            return m.group(1).strip().strip("\\"'")
    return ""


def session_start(dane):
    bot = katalog_bota(dane)
    if not bot:
        return
    folder = os.path.join(bot, PAMIEC)
    wpisy = sorted(
        (n for n in os.listdir(folder)
         if n.endswith(".md") and n != STAN and os.path.isfile(os.path.join(folder, n))),
        reverse=True,
    )
    sciezka_stanu = os.path.join(folder, STAN)
    if os.path.isfile(sciezka_stanu):
        wstep = ("Stan z pamięci bota (folder %s/), dołączony automatycznie na starcie "
                 "sesji lub po kompakcji. Poniżej treść %s/%s i lista pozostałych wpisów; "
                 "szczegóły doczytuj z plików tylko w razie potrzeby." % (PAMIEC, PAMIEC, STAN))
        stan = czytaj(sciezka_stanu).strip()
    else:
        wstep = ("Pamięć bota (folder %s/): brak pliku %s/%s. Załóż go od razu z bieżącym "
                 "stanem pracy, otwartymi sprawami i następnym krokiem. Poniżej lista "
                 "istniejących wpisów; szczegóły doczytuj z plików." % (PAMIEC, PAMIEC, STAN))
        stan = None

    wypisz(zloz_wyjscie(wstep, stan, wpisy, folder) + "\\n")


def dl(tekst):
    """Długość tak, jak liczy ją JavaScript (jednostki UTF-16)."""
    return len(tekst.encode("utf-16-le")) // 2


def utnij(tekst, miejsce):
    """Najdłuższy początek tekstu o długości dl() nie większej niż miejsce."""
    if dl(tekst) <= miejsce:
        return tekst
    tekst = tekst[:max(miejsce, 0)]
    while dl(tekst) > miejsce:
        tekst = tekst[:-1]
    return tekst


def nazwa_do_wyswietlenia(nazwa):
    """Nazwa pliku bez znaków zastępczych surrogateescape: bajt spoza UTF-8
    staje się sekwencją \\\\xNN. Do odczytu pliku służy oryginalna nazwa."""
    return nazwa.encode("utf-8", "surrogateescape").decode("utf-8", "backslashreplace")


def zloz_wyjscie(wstep, stan, wpisy, folder):
    """Stan ma pierwszeństwo: najpierw skracamy listę wpisów, dopiero potem stan.

    Wynik razem z końcowym znakiem nowej linii mieści się w LIMIT_ZNAKOW.
    """
    miejsce = LIMIT_ZNAKOW - 1
    naglowek_listy = "\\n\\n## Pozostałe wpisy w %s/ (najnowsze pierwsze)\\n\\n" % PAMIEC
    pominieto = "- (pominięto %d starszych wpisów; pełna lista w folderze " + PAMIEC + "/)"
    notka = ("\\n\\n[UCIĘTO: przekroczony limit %d znaków. Pełna treść w pliku %s/%s.]"
             % (LIMIT_ZNAKOW, PAMIEC, STAN))

    linie = ["- %s/%s: %s" % (PAMIEC, nazwa_do_wyswietlenia(n),
                              opis_wpisu(os.path.join(folder, n)) or "(brak opisu)")
             for n in wpisy]
    if not linie:
        linie = ["(brak innych wpisów)"]
    naglowek_stanu = "\\n\\n## %s/%s\\n\\n" % (PAMIEC, STAN)
    poczatek = wstep if stan is None else wstep + naglowek_stanu + stan
    calosc = poczatek + naglowek_listy + "\\n".join(linie)
    if dl(calosc) <= miejsce:
        return calosc
    # Notka o pominięciu dla najgorszego przypadku, żeby zawsze się zmieściła.
    rezerwa = dl(naglowek_listy) + dl(pominieto % max(len(wpisy), 1)) + 1

    if stan is not None:
        if dl(wstep + naglowek_stanu + stan) + rezerwa > miejsce:
            zostaje = miejsce - rezerwa - dl(wstep + naglowek_stanu) - dl(notka)
            stan = utnij(stan, zostaje).rstrip() + notka
        poczatek = wstep + naglowek_stanu + stan

    lista = []
    wolne = miejsce - dl(poczatek) - dl(naglowek_listy)
    for i, linia in enumerate(linie):
        reszta = len(linie) - i - 1
        potrzeba = dl(linia) + (1 if lista else 0)
        if reszta:
            # Miejsce na notkę, gdyby następna linia już się nie zmieściła.
            potrzeba += 1 + dl(pominieto % reszta)
        if potrzeba > wolne:
            lista.append(pominieto % (len(linie) - i))
            break
        lista.append(linia)
        wolne -= dl(linia) + (1 if len(lista) > 1 else 0)
    tekst = poczatek + naglowek_listy + "\\n".join(lista)
    return utnij(tekst, miejsce)


def pre_compact(dane):
    wypisz(
        "Ten wątek to bot z trwałą pamięcią w folderze %s/. W podsumowaniu zachowaj: "
        "otwarte sprawy, podjęte decyzje i pytania czekające na użytkownika; "
        "identyfikatory wątków, zadań, PR-ów i commitów; pracę uruchomioną w tle "
        "(co działa, gdzie i na co czekamy). Pomiń to, co jest już zapisane w %s/: "
        "po kompakcji %s/%s i lista wpisów zostaną dołączone automatycznie.\\n"
        % (PAMIEC, PAMIEC, PAMIEC, STAN)
    )


def linie_od_konca(sciezka):
    """Całe linie pliku od ostatniej do pierwszej, czytane blokami wstecz.

    Kończy po przeczytaniu MAKS_WSTECZ_BAJTOW; linia, której początku nie
    dosięgnięto, nie jest zwracana.
    """
    with open(sciezka, "rb") as f:
        f.seek(0, os.SEEK_END)
        pozycja = f.tell()
        granica = max(0, pozycja - MAKS_WSTECZ_BAJTOW)
        reszta = b""
        while pozycja > granica:
            krok = min(BLOK_BAJTOW, pozycja - granica)
            pozycja -= krok
            f.seek(pozycja)
            kawalki = (f.read(krok) + reszta).split(b"\\n")
            reszta = kawalki[0]  # może być początkiem linii z wcześniejszego bloku
            for linia in reversed(kawalki[1:]):
                yield linia
        if pozycja == 0:
            yield reszta


def zuzycie_z_usage(u):
    """Wejście + wyjście ostatniego wywołania, jak w adapterze Claude w T3.

    Po wywołaniu doradcy sumy odpowiedzi mogą liczyć kontekst dwa razy, więc
    bierzemy ostatnią iterację typu "message", gdy jest.
    """
    iteracje = u.get("iterations")
    if isinstance(iteracje, list):
        wiadomosci = [i for i in iteracje if isinstance(i, dict) and i.get("type") == "message"]
        if wiadomosci:
            u = wiadomosci[-1]
    wejscie = sum(
        u.get(k) for k in ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")
        if isinstance(u.get(k), int)
    )
    if wejscie <= 0:  # wpisy syntetyczne mają zerowe usage
        return None
    wyjscie = u.get("output_tokens")
    return wejscie + (wyjscie if isinstance(wyjscie, int) else 0)


def zuzycie_kontekstu(transcript):
    """Tokeny kontekstu z ostatniego wpisu asystenta z \`usage\` w transkrypcie.

    Gdy wcześniej (licząc od końca) trafimy na znacznik kompakcji, zwracamy
    postTokens z niego, bo starsze \`usage\` opisuje kontekst sprzed kompakcji.
    """
    for surowa in linie_od_konca(transcript):
        # Szybki filtr: duże wpisy użytkownika bez tych słów nie są parsowane.
        if b'"usage"' not in surowa and b"compact_boundary" not in surowa:
            continue
        try:
            wpis = json.loads(surowa)
        except Exception:
            continue
        if not isinstance(wpis, dict) or wpis.get("isSidechain"):
            continue
        if wpis.get("type") == "system" and wpis.get("subtype") == "compact_boundary":
            meta = wpis.get("compactMetadata") or {}
            post = meta.get("postTokens") if isinstance(meta, dict) else None
            return post if isinstance(post, int) else 0
        if wpis.get("type") != "assistant":
            continue
        wiadomosc = wpis.get("message")
        if not isinstance(wiadomosc, dict):
            continue
        u = wiadomosc.get("usage")
        if not isinstance(u, dict):
            continue
        suma = zuzycie_z_usage(u)
        if suma is not None:
            return suma
    return None


def zapisz_licznik(katalog, plik_stanu, tokeny):
    """Zapis atomowy: mkstemp tworzy nowy plik (O_EXCL), os.replace podmienia
    samą nazwę, więc żadne dowiązanie nie jest śledzone."""
    fd, tymczasowy = tempfile.mkstemp(dir=katalog, prefix=".", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump({"przypomniano_przy": tokeny}, f)
        os.replace(tymczasowy, plik_stanu)
    except BaseException:
        os.unlink(tymczasowy)
        raise


def katalog_stanu():
    """Prywatny katalog na liczniki przypomnień albo None, gdy jest podejrzany."""
    baza = os.environ.get("XDG_STATE_HOME")
    if not baza or not os.path.isabs(baza):
        baza = os.path.join(os.path.expanduser("~"), ".local", "state")
    katalog = os.path.join(baza, "bot-kontekst")
    os.makedirs(katalog, mode=0o700, exist_ok=True)
    st = os.lstat(katalog)
    # Dowiązanie albo cudzy katalog: nie zapisujemy nic.
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid():
        return None
    if stat.S_IMODE(st.st_mode) != 0o700:
        os.chmod(katalog, 0o700)
    return katalog


def prompt_submit(dane):
    transcript = dane.get("transcript_path")
    if not isinstance(transcript, str) or not os.path.isfile(transcript):
        return
    try:
        prog = int(os.environ.get("BOT_KONTEKST_PROG", DOMYSLNY_PROG))
    except ValueError:
        prog = DOMYSLNY_PROG
    tokeny = zuzycie_kontekstu(transcript)
    if tokeny is None:
        return

    sesja = re.sub(r"[^A-Za-z0-9_-]", "_", str(dane.get("session_id") or "brak"))[:100]
    # Licznik tylko ogranicza powtórki. Gdy nie da się go odczytać ani zapisać,
    # przypominamy przy każdej wiadomości powyżej progu: lepiej za często niż wcale.
    try:
        katalog = katalog_stanu()
    except Exception:
        katalog = None
    plik_stanu = os.path.join(katalog, sesja + ".json") if katalog else None

    if tokeny < prog:
        # Po kompakcji kontekst spada poniżej progu: licznik się zeruje.
        if plik_stanu and os.path.lexists(plik_stanu):
            os.remove(plik_stanu)
        return

    if plik_stanu:
        ostatnio = None
        try:
            fd = os.open(plik_stanu, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
            with os.fdopen(fd, encoding="utf-8") as f:
                ostatnio = json.load(f).get("przypomniano_przy")
        except Exception:
            pass
        if isinstance(ostatnio, int) and ostatnio <= tokeny < ostatnio + KROK:
            return
        try:
            zapisz_licznik(katalog, plik_stanu, tokeny)
        except Exception:
            pass
    wypisz(
        "[Pamięć bota] Kontekst zajmuje ok. %d tokenów (próg %d): zanim przejdziesz do "
        "dalszej pracy, zaktualizuj %s/%s, bo kompakcja nastąpi automatycznie.\\n"
        % (tokeny, prog, PAMIEC, STAN)
    )


TRYBY = {
    "session-start": session_start,
    "SessionStart": session_start,
    "pre-compact": pre_compact,
    "PreCompact": pre_compact,
    "prompt-submit": prompt_submit,
    "UserPromptSubmit": prompt_submit,
}


def main():
    dane = wczytaj_wejscie()
    tryb = sys.argv[1] if len(sys.argv) > 1 else dane.get("hook_event_name")
    funkcja = TRYBY.get(tryb)
    if funkcja:
        funkcja(dane)


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        pass
    sys.exit(0)
`;
