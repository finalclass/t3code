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
import sys
import tempfile

PAMIEC = "pamiec"
STAN = "stan-biezacy.md"
# Claude Code tnie wyjście hooka powyżej 10 000 znaków (reszta trafia do pliku,
# a w kontekście zostaje tylko 2 000 znaków podglądu), więc trzymamy się niżej.
LIMIT_ZNAKOW = 9000
DOMYSLNY_PROG = 130000
KROK = 20000
OGON_BAJTOW = 512 * 1024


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
    lista = "\\n".join(
        "- %s/%s: %s" % (PAMIEC, n, opis_wpisu(os.path.join(folder, n)) or "(brak opisu)")
        for n in wpisy
    ) or "(brak innych wpisów)"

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

    naglowek_listy = "\\n\\n## Pozostałe wpisy w %s/ (najnowsze pierwsze)\\n\\n" % PAMIEC
    notka = ("\\n\\n[UCIĘTO: przekroczony limit %d znaków. Pełna treść w plikach %s/.]"
             % (LIMIT_ZNAKOW, PAMIEC))

    if stan is None:
        tekst = wstep + naglowek_listy + lista
    else:
        tekst = wstep + "\\n\\n## %s/%s\\n\\n" % (PAMIEC, STAN) + stan + naglowek_listy + lista
        if len(tekst) > LIMIT_ZNAKOW:
            # Najpierw skracamy stan, ale zostawiamy mu co najmniej połowę limitu.
            reszta = len(tekst) - len(stan) + len(notka)
            miejsce = max(LIMIT_ZNAKOW - reszta, LIMIT_ZNAKOW // 2)
            stan = stan[:miejsce].rstrip() + notka
            tekst = wstep + "\\n\\n## %s/%s\\n\\n" % (PAMIEC, STAN) + stan + naglowek_listy + lista
    if len(tekst) > LIMIT_ZNAKOW:
        tekst = tekst[:LIMIT_ZNAKOW - len(notka)].rstrip() + notka
    wypisz(tekst + "\\n")


def pre_compact(dane):
    wypisz(
        "Ten wątek to bot z trwałą pamięcią w folderze %s/. W podsumowaniu zachowaj: "
        "otwarte sprawy, podjęte decyzje i pytania czekające na użytkownika; "
        "identyfikatory wątków, zadań, PR-ów i commitów; pracę uruchomioną w tle "
        "(co działa, gdzie i na co czekamy). Pomiń to, co jest już zapisane w %s/: "
        "po kompakcji %s/%s i lista wpisów zostaną dołączone automatycznie.\\n"
        % (PAMIEC, PAMIEC, PAMIEC, STAN)
    )


def zuzycie_kontekstu(transcript):
    """Tokeny kontekstu z ostatniego wpisu asystenta z \`usage\` w ogonie transkryptu.

    Gdy wcześniej (licząc od końca) trafimy na znacznik kompakcji, zwracamy
    postTokens z niego, bo starsze \`usage\` opisuje kontekst sprzed kompakcji.
    """
    with open(transcript, "rb") as f:
        f.seek(0, os.SEEK_END)
        rozmiar = f.tell()
        f.seek(max(0, rozmiar - OGON_BAJTOW))
        ogon = f.read()
    linie = ogon.split(b"\\n")
    if rozmiar > OGON_BAJTOW:
        linie = linie[1:]  # pierwsza linia jest prawdopodobnie ucięta
    for surowa in reversed(linie):
        if not surowa.strip():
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
        suma = sum(
            u.get(k) for k in ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")
            if isinstance(u.get(k), int)
        )
        if suma > 0:  # wpisy syntetyczne mają zerowe usage
            return suma
    return None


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
    katalog = os.path.join(tempfile.gettempdir(), "bot-kontekst-%s" % os.getuid())
    plik_stanu = os.path.join(katalog, sesja + ".json")

    if tokeny < prog:
        # Po kompakcji kontekst spada poniżej progu: licznik się zeruje.
        if os.path.exists(plik_stanu):
            os.remove(plik_stanu)
        return

    ostatnio = None
    try:
        ostatnio = json.loads(czytaj(plik_stanu)).get("przypomniano_przy")
    except Exception:
        pass
    if isinstance(ostatnio, int) and ostatnio <= tokeny < ostatnio + KROK:
        return

    os.makedirs(katalog, mode=0o700, exist_ok=True)
    with open(plik_stanu, "w", encoding="utf-8") as f:
        json.dump({"przypomniano_przy": tokeny}, f)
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
