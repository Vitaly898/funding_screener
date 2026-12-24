#!/bin/bash
set -eu

vps=root@213.239.157.103
url=http://213.239.157.103:18787

# SSH can ask for the VPS password via the controlling terminal.
ssh -o ConnectTimeout=10 "$vps" 'sh -se' <<'REMOTE'
cd /opt/funding-screener
override=compose.override.yaml
config='services:
  screener:
    ports:
      - "0.0.0.0:18787:8787"'

id=$(docker compose ps -q screener)
if [ -z "$id" ]; then
  echo 'В /opt/funding-screener не найден работающий сервис screener.' >&2
  exit 1
fi

for other in compose.override.yml docker-compose.override.yml docker-compose.override.yaml; do
  if [ -e "$other" ]; then
    echo "Уже существует $other. Нужна ручная проверка конфигурации." >&2
    exit 1
  fi
done

created=no
if [ -e "$override" ]; then
  if [ "$(cat "$override")" != "$config" ]; then
    echo "В $override уже есть другие настройки. Файл не изменён." >&2
    exit 1
  fi
else
  (set -C; printf '%s\n' "$config" > "$override")
  created=yes
fi

if ! docker compose config -q || ! docker compose up -d --no-deps --no-build screener; then
  if [ "$created" = yes ]; then
    rm "$override"
    docker compose up -d --no-deps --no-build screener
  fi
  exit 1
fi
REMOTE

if ! curl --noproxy '*' -fsS --connect-timeout 4 --max-time 8 --retry 3 --retry-connrefused "$url/" -o /dev/null; then
  echo 'Не удалось открыть скринер с Mac. Проверь входящий TCP-порт 18787 в сетевом экране VPS.'
  exit 1
fi
echo "Скринер доступен по адресу $url. Сохрани его в закладках."
open "$url"
