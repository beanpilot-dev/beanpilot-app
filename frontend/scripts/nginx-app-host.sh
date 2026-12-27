#!/bin/sh
set -eu

# Only a single literal name may be inserted into the application server block.
host="${BEANPILOT_APP_HOST:-}"
case "$host" in
    '') host='localhost 127.0.0.1 [::1]' ;;
    '[::1]') ;;
    *[!A-Za-z0-9.-]*|[.-]*|*[.-]|*..*|*.-*|*-.*)
        echo 'BEANPILOT_APP_HOST must be a hostname without scheme, wildcard or port' >&2
        exit 1 ;;
esac
printf 'server_name %s;\n' "$host" > /etc/nginx/snippets/beanpilot-host.conf
