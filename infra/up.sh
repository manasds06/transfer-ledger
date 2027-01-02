#!/bin/sh
# Creates or updates everything on AWS. CDK shows permission changes and asks before making them.
set -eu
cd "$(dirname "$0")"
region=us-east-2
name=app-$(date -u +%Y%m%d-%H%M%S).zip
mkdir -p cdk.out
./package.sh "$PWD/cdk.out/$name"
npx cdk deploy TransferLedgerAlerts TransferLedgerDatabase TransferLedgerCode
bucket=$(aws cloudformation describe-stacks --region $region --stack-name TransferLedgerCode \
  --query "Stacks[0].Outputs[?OutputKey=='PackagesBucket'].OutputValue" --output text)
aws s3 cp --region $region --no-progress "cdk.out/$name" "s3://$bucket/$name"
rm "cdk.out/$name"
PACKAGE=$name npx cdk deploy TransferLedgerSite
