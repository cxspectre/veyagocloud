#!/bin/zsh
# wallet-pass-secrets.sh — load the Pass Type ID certificate into the wallet-pass
# Edge Function's secrets. Run it yourself: it asks for the .p12 password, and
# the private key goes straight from your disk to Supabase, nowhere else.
#
#   tools/wallet-pass-secrets.sh ~/Desktop/provisum-pass.p12 ~/Downloads/AppleWWDRCAG4.cer
#   PROJECT_REF=<ref> tools/wallet-pass-secrets.sh …   # wallet-pass's own project (MOVE.md)
#
# Needs: the Supabase CLI (logged in), openssl. Without PROJECT_REF the secrets go to the project
# `supabase link` points at; with it, to that project only. Supabase secrets are project-wide, so
# whichever project gets them, every function in it can read them.
# Writes nothing to the repository; the temporary PEM files are removed on exit.
set -euo pipefail

P12=${1:?usage: wallet-pass-secrets.sh <pass.p12> <AppleWWDRCAG4.cer>}
WWDR=${2:?usage: wallet-pass-secrets.sh <pass.p12> <AppleWWDRCAG4.cer>}
PASS_TYPE_ID=${PASS_TYPE_ID:-pass.app.veyago.Provisum.emergency}
TEAM_ID=${TEAM_ID:-BGDHS535L3}
PROJECT_REF=${PROJECT_REF:-}
TARGET=()
if [[ -n "$PROJECT_REF" ]]; then TARGET=(--project-ref "$PROJECT_REF"); fi

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
chmod 700 "$WORK"

print "Reading $P12 (enter the password you chose when exporting it)…"
read -rs "P12PASS?Password: "; print
export P12PASS
openssl pkcs12 -in "$P12" -clcerts -nokeys -passin env:P12PASS -out "$WORK/cert.pem" 2>/dev/null \
  || openssl pkcs12 -legacy -in "$P12" -clcerts -nokeys -passin env:P12PASS -out "$WORK/cert.pem"
openssl pkcs12 -in "$P12" -nocerts -nodes -passin env:P12PASS -out "$WORK/key.pem" 2>/dev/null \
  || openssl pkcs12 -legacy -in "$P12" -nocerts -nodes -passin env:P12PASS -out "$WORK/key.pem"
unset P12PASS
openssl x509 -inform DER -in "$WWDR" -out "$WORK/wwdr.pem" 2>/dev/null || cp "$WWDR" "$WORK/wwdr.pem"

# Only the PEM blocks, with newlines written as \n (the function accepts both).
pem_line() { sed -n '/-----BEGIN/,/-----END/p' "$1" | awk '{printf "%s\\n", $0}'; }

SUBJECT=$(openssl x509 -in "$WORK/cert.pem" -noout -subject)
print "Certificate: $SUBJECT"
[[ "$SUBJECT" == *"$PASS_TYPE_ID"* ]] || { print -u2 "This certificate is not for $PASS_TYPE_ID."; exit 1; }

{
  print "PASS_TYPE_ID=$PASS_TYPE_ID"
  print "PASS_TEAM_ID=$TEAM_ID"
  print "PASS_CERT_PEM=\"$(pem_line "$WORK/cert.pem")\""
  print "PASS_KEY_PEM=\"$(pem_line "$WORK/key.pem")\""
  print "PASS_WWDR_PEM=\"$(pem_line "$WORK/wwdr.pem")\""
  print "WALLET_IP_SALT=$(openssl rand -hex 32)"
} > "$WORK/secrets.env"

supabase secrets set "${TARGET[@]}" --env-file "$WORK/secrets.env"
print "Done. Six secrets set for wallet-pass on ${PROJECT_REF:-the linked project}; the temporary files are gone."
