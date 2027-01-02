#!/bin/sh
# Lists what is still in the account after the database is taken down. It deletes nothing.
set -eu
export AWS_PAGER="" AWS_REGION=us-east-2
echo 'Databases:';  aws rds describe-db-clusters --query 'DBClusters[].DBClusterIdentifier' --output text
echo 'Snapshots:';  aws rds describe-db-cluster-snapshots --query 'DBClusterSnapshots[].DBClusterSnapshotIdentifier' --output text
echo 'Kept backups:'; aws rds describe-db-cluster-automated-backups --query 'DBClusterAutomatedBackups[].DBClusterIdentifier' --output text
echo 'Stacks (TransferLedgerAlerts is the free spending alert, and stays on purpose):'
aws cloudformation describe-stacks --query 'Stacks[].StackName' --output text
