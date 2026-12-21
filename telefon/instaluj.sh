#!/data/data/com.termux/files/usr/bin/bash
# RSS Kreator – instalacja na telefonie (Termux).
# Uruchom w Termuxie:
#   curl -fsSLo instaluj.sh https://raw.githubusercontent.com/michalkiso-cloud/rss-kreator/main/telefon/instaluj.sh && bash instaluj.sh
set -e
REPO="michalkiso-cloud/rss-kreator"
DIR="$HOME/rss-kreator"

echo "== 1/5 Pakiety Termuxa (kilka minut przy pierwszym razie)"
pkg update -y
pkg install -y python git termux-api
if ! pkg install -y python-lxml; then
  echo "Brak gotowego lxml – kompiluję (to potrwa dłużej)"
  pkg install -y libxml2 libxslt clang make
  pip install lxml
fi

echo "== 2/5 Biblioteki Pythona"
pip install --upgrade requests cssselect feedparser

echo "== 3/5 Token GitHub"
echo "Wklej token (github_pat_…) z uprawnieniami Contents: Read and write oraz Actions: Read and write dla $REPO."
echo "Znaki nie będą widoczne podczas wklejania – to normalne. Potem Enter."
read -rs TOKEN
echo
[ -n "$TOKEN" ] || { echo "Nie podano tokenu."; exit 1; }
URL="https://x-access-token:${TOKEN}@github.com/${REPO}.git"

echo "== 4/5 Pobieranie repozytorium"
if [ -d "$DIR/.git" ]; then
  git -C "$DIR" remote set-url origin "$URL"
  git -C "$DIR" fetch -q --depth=1 origin main
  git -C "$DIR" reset -q --hard origin/main
else
  git clone -q --depth=1 "$URL" "$DIR"
fi
git -C "$DIR" config user.name "rss-kreator (telefon)"
git -C "$DIR" config user.email "355420904+michalkiso-cloud@users.noreply.github.com"
chmod 600 "$DIR/.git/config"
chmod +x "$DIR/telefon/odswiez.sh"

echo "== 5/5 Uruchamianie co godzinę"
termux-job-scheduler --cancel --job-id 4242 >/dev/null 2>&1 || true
termux-job-scheduler --job-id 4242 --period-ms 3600000 --network any --persisted true \
  --script "$DIR/telefon/odswiez.sh"

echo "Pierwsze odświeżenie teraz:"
bash "$DIR/telefon/odswiez.sh" --pokaz
echo
echo "Gotowe. Telefon będzie odświeżał kanały „z telefonu” mniej więcej co godzinę."
echo "Dziennik: ~/rss-kreator-log.txt   Ręcznie: bash ~/rss-kreator/telefon/odswiez.sh --pokaz"
echo "WAŻNE: Ustawienia Androida → Aplikacje → Termux i Termux:API → Bateria → Bez ograniczeń."
