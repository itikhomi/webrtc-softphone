#!/bin/sh
# Test PBX entrypoint: copy the mounted configuration, put the SIP password in, create a self-signed certificate for
# WSS on first start, run Asterisk in the foreground.
set -eu

: "${SIP_PASSWORD:?SIP_PASSWORD is required}"
case "$SIP_PASSWORD" in
  *[!A-Za-z0-9._-]*) echo "SIP_PASSWORD may contain only letters, digits, dot, underscore and dash" >&2; exit 2 ;;
esac

mkdir -p /etc/asterisk/keys /var/run/asterisk /var/log/asterisk /var/spool/asterisk /var/lib/asterisk
for file in /opt/pbx/config/*.conf; do
  sed 's/\r$//' "$file" > "/etc/asterisk/$(basename "$file")"
done
sed -i "s/@SIP_PASSWORD@/${SIP_PASSWORD}/g" /etc/asterisk/pjsip.conf

keys=/etc/asterisk/keys
if [ ! -s "$keys/asterisk.crt" ] || [ ! -s "$keys/asterisk.key" ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj "/CN=localhost" \
    -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
    -keyout "$keys/asterisk.key" -out "$keys/asterisk.crt" 2>/dev/null
fi

chown -R asterisk:asterisk /etc/asterisk /var/lib/asterisk /var/spool/asterisk /var/run/asterisk /var/log/asterisk
exec asterisk -f -U asterisk -G asterisk -vvv
