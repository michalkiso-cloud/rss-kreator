#!/data/data/com.termux/files/usr/bin/bash
# Odświeża kanały oznaczone w kreatorze jako „pobieraj z telefonu” i wypycha je na GitHuba.
# Całość w { } – bash wczytuje skrypt w całości, więc aktualizacja pliku przez git w trakcie nie szkodzi.
{
DIR="$HOME/rss-kreator"
LOG="$HOME/rss-kreator-log.txt"
LOCK="$HOME/.rss-kreator.lock"
if [ "$1" != "--pokaz" ]; then
  exec >>"$LOG" 2>&1
fi
# tylko jedno uruchomienie naraz (np. ręczne + automatyczne)
if ! mkdir "$LOCK" 2>/dev/null; then
  if [ -n "$(find "$LOCK" -mmin +20 2>/dev/null)" ]; then
    rm -rf "$LOCK"; mkdir "$LOCK"
  else
    echo "== $(date '+%Y-%m-%d %H:%M:%S') już trwa inne odświeżanie – pomijam"; exit 0
  fi
fi
trap 'rm -rf "$LOCK"' EXIT
echo "== $(date '+%Y-%m-%d %H:%M:%S')"
cd "$DIR" || exit 1
for i in 1 2 3; do
  git fetch -q --depth=1 origin main && git reset -q --hard origin/main || { sleep 20; continue; }
  # ręczne uruchomienie (--pokaz) odświeża wszystko od razu, automatyczne – według częstotliwości kanału
  if [ "$1" = "--pokaz" ]; then python kreator/rss_kreator.py build --runner telefon --force
  else python kreator/rss_kreator.py build --runner telefon; fi
  git add docs/feeds docs/status-telefon.json; [ -d stan ] && git add stan
  if git diff --cached --quiet; then echo "Bez zmian"; break; fi
  git commit -q -m "Kanały z telefonu: odświeżenie"
  if git push -q origin HEAD:main; then echo "Wysłano"; break; fi
  echo "Push odrzucony (ktoś zapisał w międzyczasie) – ponawiam"
  sleep $((i * 10))
done
# dziennik nie rośnie w nieskończoność
[ -f "$LOG" ] && tail -n 400 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
exit 0
}
