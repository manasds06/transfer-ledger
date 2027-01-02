#!/bin/sh
# Runs src/aws/check.ts against the database on AWS.
set -eu
host=$(aws cloudformation describe-stacks --region us-east-2 --stack-name TransferLedgerDatabase \
  --query "Stacks[0].Outputs[?OutputKey=='DatabaseHost'].OutputValue" --output text)
cd "$(dirname "$0")/.."
AWS_REGION=us-east-2 DATABASE_LOGIN=aws DATABASE_URL="postgres://postgres@$host:5432/postgres" node src/aws/check.ts
