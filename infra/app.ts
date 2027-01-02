import { App, ArnFormat, CfnOutput, Duration, LegacyStackSynthesizer, RemovalPolicy, Stack } from 'aws-cdk-lib'
import { CfnBudget } from 'aws-cdk-lib/aws-budgets'
import { PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam'
import { WebFunction, WebFunctionAuthType, WebFunctionCode, WebFunctionRuntime } from 'aws-cdk-lib/aws-lambda'
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs'
import { CfnDBCluster } from 'aws-cdk-lib/aws-rds'
import { BlockPublicAccess, Bucket, BucketEncryption } from 'aws-cdk-lib/aws-s3'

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

const SITE = 'transfer-ledger'

/** Holds the packaged app. Lambda reads it from here. */
const code = new Stack(app, 'TransferLedgerCode', options())
const bucket = new Bucket(code, 'Packages', {
  versioned: true, // Lambda insists on it
  encryption: BucketEncryption.S3_MANAGED,
  blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
  enforceSSL: true,
  removalPolicy: RemovalPolicy.DESTROY,
})
bucket.addToResourcePolicy(new PolicyStatement({
  principals: [new ServicePrincipal('lambda.amazonaws.com')],
  actions: ['s3:GetObject', 's3:GetObjectVersion'],
  resources: [bucket.arnForObjects('*')],
  conditions: { ArnLike: { 'aws:SourceArn': code.formatArn({ service: 'lambda', resource: 'web-function', resourceName: `${SITE}/*` }) } },
}))
new CfnOutput(code, 'PackagesBucket', { value: bucket.bucketName })

const site = new Stack(app, 'TransferLedgerSite', options())
// Lambda writes to the second log and copies it to the first. Left to itself, it would keep both forever.
const [log, localLog] = ['', '.local'].map((suffix) => new LogGroup(site, `Logs${suffix}`, {
  logGroupName: `/aws/lambda/web/${SITE}${suffix}`,
  retention: RetentionDays.TWO_WEEKS,
  removalPolicy: RemovalPolicy.DESTROY,
})) as [LogGroup, LogGroup]

/** All the website may do on AWS: write its own logs and log in to this one database. */
const role = new Role(site, 'Role', { assumedBy: new ServicePrincipal('lambda.amazonaws.com') })
role.addToPrincipalPolicy(new PolicyStatement({
  actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'],
  resources: [log.logGroupArn, localLog.logGroupArn],
}))
role.addToPrincipalPolicy(new PolicyStatement({
  actions: ['rds-db:connect'],
  resources: [site.formatArn({
    service: 'rds-db', resource: 'dbuser', resourceName: `${cluster.attrDbClusterResourceId}/postgres`,
    arnFormat: ArnFormat.COLON_RESOURCE_NAME,
  })],
}))

const web = new WebFunction(site, 'Web', {
  webFunctionName: SITE,
  runtime: WebFunctionRuntime.NODEJS_24_X,
  code: WebFunctionCode.fromBucket(
    Bucket.fromBucketName(site, 'Packages', bucket.bucketName), process.env.PACKAGE ?? 'not-uploaded.zip'),
  entryPoint: 'src/server/main.ts',
  environment: {
    DEMO: 'on',
    DEMO_COPIES: '20',
    DATABASE_LOGIN: 'aws',
    DATABASE_URL: `postgres://postgres@${cluster.attrEndpointAddress}:5432/postgres`,
  },
  // The first visitor after a quiet spell waits for the database to wake, and once a day for fresh data.
  timeout: Duration.minutes(2),
  role,
  logGroup: log,
  // Open to everyone: the app decides who sees what.
  defaultEndpointAuth: WebFunctionAuthType.APPLICATION_MANAGED,
  // The lowest limits AWS allows, so that a flood of requests cannot run up a large bill.
  defaultEndpoint: { maxEnvironments: 2, rateLimit: 100 },
})
web.node.addDependency(role, localLog)
new CfnOutput(site, 'Address', { value: `https://${web.endpoint.domainName}` })
