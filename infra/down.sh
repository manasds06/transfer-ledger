#!/bin/sh
# Deletes the website and the database with everything in it. The free spending alert stays.
set -eu
cd "$(dirname "$0")"
export AWS_PAGER="" AWS_REGION=us-east-2
npx cdk destroy TransferLedgerSite
bucket=$(aws cloudformation describe-stacks --stack-name TransferLedgerCode \
  --query "Stacks[0].Outputs[?OutputKey=='PackagesBucket'].OutputValue" --output text)
# AWS only deletes an empty bucket, and this one keeps old versions.
aws s3api list-object-versions --bucket "$bucket" --query '[Versions,DeleteMarkers][][].[Key,VersionId]' --output text |
  while read -r key version; do
    [ "$key" = None ] || aws s3api delete-object --bucket "$bucket" --key "$key" --version-id "$version" > /dev/null
  done
npx cdk destroy TransferLedgerCode TransferLedgerDatabase
./leftovers.sh
