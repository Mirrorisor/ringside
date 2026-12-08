#!/usr/bin/env bash
# Asserts that a TLS endpoint negotiates the post-quantum hybrid key exchange X25519MLKEM768 over TLS 1.3, and (unless
# ALLOW_TLS12=1) that it refuses TLS 1.2, the one protocol version that cannot use it. See docs/security.md.
#
#   scripts/check-pq-tls.sh [host] [port] [sni]        default host: app.ringsideperps.com, port 443, sni = host
#   CONNECT_HOST=127.0.0.1 scripts/check-pq-tls.sh localhost 8443   connect to one address, send another name
#
# Needs OpenSSL >= 3.5 (the first release with ML-KEM). If the local openssl is older and Docker is available, it runs the same
# check in an Alpine container (OPENSSL_IMAGE, default alpine:3.22, which ships OpenSSL 3.5).
set -euo pipefail
HOST=${1:-app.ringsideperps.com}
PORT=${2:-443}
SNI=${3:-$HOST}
CONNECT=${CONNECT_HOST:-$HOST}
WANT=X25519MLKEM768

run_openssl() {
  if openssl version 2>/dev/null | awk '{split($2,v,"."); exit !((v[1]>3) || (v[1]==3 && v[2]>=5))}'; then
    openssl "$@"
  elif command -v docker >/dev/null; then
    docker run --rm -i --network host "${OPENSSL_IMAGE:-alpine:3.22}" sh -c 'apk add -q --no-cache openssl >/dev/null && openssl "$@"' sh "$@"
  else
    echo "check-pq-tls: needs OpenSSL >= 3.5 (found: $(openssl version 2>/dev/null || echo none)) or Docker" >&2; exit 2
  fi
}

fail=0
out=$(run_openssl s_client -connect "$CONNECT:$PORT" -servername "$SNI" -tls1_3 </dev/null 2>&1 || true)
group=$(printf '%s\n' "$out" | sed -n 's/^Negotiated TLS1.3 group: //p' | head -1)
if [ "$group" = "$WANT" ]; then
  echo "ok   $SNI:$PORT negotiates TLS 1.3 with $group (post-quantum hybrid)"
else
  echo "FAIL $SNI:$PORT negotiated group '${group:-none}', expected $WANT" >&2
  printf '%s\n' "$out" | grep -E 'error|alert|Cipher is|Protocol' >&2 || true
  fail=1
fi

if [ "${ALLOW_TLS12:-0}" != 1 ]; then
  out12=$(run_openssl s_client -connect "$CONNECT:$PORT" -servername "$SNI" -tls1_2 </dev/null 2>&1 || true)
  if grep -qE '^New, TLSv1\.2' <<<"$out12"; then
    echo "FAIL $SNI:$PORT still accepts TLS 1.2 (classical-only key exchange); set ALLOW_TLS12=1 to skip this check" >&2
    fail=1
  else
    echo "ok   $SNI:$PORT refuses TLS 1.2"
  fi
fi
exit "$fail"
