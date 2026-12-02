#!/bin/sh
set -eu
mkdir -p /etc/nginx/tls
if [ ! -s /etc/nginx/tls/server.crt ] || [ ! -s /etc/nginx/tls/server.key ]; then
    umask 077
    openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj '/CN=localhost' \
        -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1' \
        -keyout /etc/nginx/tls/server.key -out /etc/nginx/tls/server.crt 2>/dev/null
fi
