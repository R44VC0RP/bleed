#!/usr/bin/env bash
# with-secrets.sh NAME=<secret id>... -- <command>...: reads each AWS Secrets
# Manager secret using the AWS credentials in this step's environment, masks
# every non-empty line, drops the AWS credentials, and execs <command> with
# each secret exported as NAME. Nothing is written to $GITHUB_ENV.
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

for name in AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN; do
  [ -n "${!name:-}" ] || die "$name is not set; pass configure-aws-credentials step outputs to this step."
done
while [ $# -gt 0 ] && [ "$1" != -- ]; do
  name=${1%%=*}
  id=${1#*=}
  [[ "$name" =~ ^[A-Z][A-Z0-9_]*$ ]] && [ "$id" != "$1" ] && [ -n "$id" ] ||
    die "Expected NAME=<secret id>, not $1."
  value=$(aws secretsmanager get-secret-value --region us-east-1 --secret-id "$id" \
    --query SecretString --output text) || die "Could not read $id."
  [ -n "$value" ] && [ "$value" != None ] || die "$id is empty."
  while IFS= read -r line; do
    [ -z "$line" ] || echo "::add-mask::$line"
  done <<< "$value"
  export "$name=$value"
  shift
done
[ "${1:-}" = -- ] && [ $# -gt 1 ] || die "Usage: with-secrets.sh NAME=<secret id>... -- <command>..."
shift
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN value
exec "$@"
