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
# zapas za zegar GitHuba: poproś GitHuba o zwykłe odświeżenie kanałów (każdy kanał i tak pilnuje swojej częstotliwości).
# Wymaga w tokenie telefonu uprawnienia „Actions: Read and write”; bez niego GitHub odpowie 403 i nic się nie stanie.
TOKEN=$(git -C "$DIR" remote get-url origin | sed -n 's#https://[^:]*:\([^@]*\)@.*#\1#p')
REPO=$(git -C "$DIR" remote get-url origin | sed -n 's#.*github.com/\([^/]*/[^/.]*\).*#\1#p')
if [ -n "$TOKEN" ] && [ -n "$REPO" ]; then
  CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST \
    -H "Authorization: Bearer $TOKEN" -H "Accept: application/vnd.github+json" \
    "https://api.github.com/repos/$REPO/actions/workflows/feeds.yml/dispatches" \
    -d '{"ref":"main","inputs":{"only":"","force":"false"}}')
  case "$CODE" in
    204) echo "GitHub: uruchomiono odświeżanie kanałów" ;;
    403) echo "GitHub: token telefonu nie ma uprawnienia Actions (Read and write) – pomijam" ;;
    *)   echo "GitHub: odpowiedź $CODE przy uruchamianiu odświeżania" ;;
  esac
fi
# dziennik nie rośnie w nieskończoność
[ -f "$LOG" ] && tail -n 400 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
exit 0
}
