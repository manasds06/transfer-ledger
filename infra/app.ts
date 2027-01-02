import { App, LegacyStackSynthesizer, CfnOutput, RemovalPolicy, Stack } from 'aws-cdk-lib'
import { CfnBudget } from 'aws-cdk-lib/aws-budgets'
import { CfnDBCluster } from 'aws-cdk-lib/aws-rds'

const ALERT_EMAIL = process.env.ALERT_EMAIL
if (!ALERT_EMAIL) throw new Error('Put ALERT_EMAIL=you@example.com in the .env file first. The spending alert goes there.')

const app = new App()
// Nothing here uploads files, so it deploys as whoever is signed in, without the bucket and roles CDK usually sets up first.
const options = () => ({ env: { region: 'us-east-2' }, synthesizer: new LegacyStackSynthesizer() })

/** Kept apart from the rest, so that taking the demo down leaves the alert in place. */
const alerts = new Stack(app, 'TransferLedgerAlerts', options())
const subscribers = [{ subscriptionType: 'EMAIL', address: ALERT_EMAIL }]
new CfnBudget(alerts, 'Budget', {
  budget: {
    budgetName: 'transfer-ledger',
    budgetType: 'COST',
    timeUnit: 'MONTHLY',
    budgetLimit: { amount: 5, unit: 'USD' },
    // Credits would otherwise cancel the cost, and the alert would stay silent while they run out.
    costTypes: { includeCredit: false, includeRefund: false },
  },
  notificationsWithSubscribers: [
    { notification: { notificationType: 'ACTUAL', comparisonOperator: 'GREATER_THAN', threshold: 100 }, subscribers },
    { notification: { notificationType: 'FORECASTED', comparisonOperator: 'GREATER_THAN', threshold: 100 }, subscribers },
  ],
})

const data = new Stack(app, 'TransferLedgerDatabase', options())
data.addStackDependency(alerts)
const cluster = new CfnDBCluster(data, 'Cluster', {
  engine: 'aurora-postgresql',
  // No private network and no password: it is reached through AWS's gateway with a short-lived token.
  withExpressConfiguration: true,
  // Sleeps after five quiet minutes, and never grows past one unit (about 2 GB of memory).
  serverlessV2ScalingConfiguration: { minCapacity: 0, maxCapacity: 1, secondsUntilAutoPause: 300 },
  // Needed: without a tag of our own, AWS answers this kind of request with an internal error (seen January 2027).
  tags: [{ key: 'project', value: 'transfer-ledger' }],
})
// The data is made up, so deleting the stack leaves no snapshot behind.
cluster.applyRemovalPolicy(RemovalPolicy.DESTROY)
new CfnOutput(data, 'DatabaseHost', { value: cluster.attrEndpointAddress })
new CfnOutput(data, 'DatabaseId', { value: cluster.ref })
