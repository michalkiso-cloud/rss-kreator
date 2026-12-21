#!/data/data/com.termux/files/usr/bin/bash
# Odświeża kanały oznaczone w kreatorze jako „pobieraj z telefonu” i wypycha je na GitHuba.
DIR="$HOME/rss-kreator"
LOG="$HOME/rss-kreator-log.txt"
if [ "$1" != "--pokaz" ]; then
  exec >>"$LOG" 2>&1
fi
echo "== $(date '+%Y-%m-%d %H:%M:%S')"
cd "$DIR" || exit 1
for i in 1 2 3; do
  git fetch -q --depth=1 origin main && git reset -q --hard origin/main || { sleep 20; continue; }
  python kreator/rss_kreator.py build --runner telefon
  git add docs/feeds docs/status-telefon.json
  if git diff --cached --quiet; then echo "Bez zmian"; break; fi
  git commit -q -m "Kanały z telefonu: odświeżenie"
  if git push -q origin HEAD:main; then echo "Wysłano"; break; fi
  echo "Push odrzucony (ktoś zapisał w międzyczasie) – ponawiam"
  sleep $((i * 10))
done
# dziennik nie rośnie w nieskończoność
[ -f "$LOG" ] && tail -n 400 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
exit 0
