# Change Log

All notable changes to the Garnet Framework will be documented in this file. 

## [1.7.0] - 2026-11-30

### New Features

- **Deployment circuit breakers on every broker service**: a release whose tasks cannot start is now detected and rolled back automatically. Previously only the concentrated service had this, so in the distributed architecture a failed deployment could hang for hours instead of reverting
- **Opt-in blue/green deployments** for the concentrated architecture, using native ECS support (no CodeDeploy). A second task set is started and put behind an internal test listener before production traffic shifts to it, then the previous task set is retained for a bake window so rollback is a listener swap. Garnet adds no check between the two shifts: in the two measured releases production followed the test listener 17 and 18 seconds later. To test a release there before it takes traffic, add an ECS lifecycle hook. Configure with `deployment_strategy` in `configuration.ts`. Not available for the distributed architecture, and not safe for Scorpio releases carrying a schema migration — see [DEPLOYMENT.md](DEPLOYMENT.md)
- **CI/CD pipelines** (GitHub Actions): gated lint, typecheck, unit test, security scan and synth stages on every pull request, and a staged dev/stage/prod delivery pipeline using OIDC role assumption with approval gates. Delivery runs only in a repository that turns it on with the repository variable `GARNET_CD_ENABLED`, so a push to `main` deploys nothing before the deploy role and the Environments are set up. The security scan runs `npm audit` on the dependencies Garnet runs, and gitleaks 8.30.1, checked against its pinned SHA-256, over every commit in the history. Includes a post-deploy smoke test that exercises the deployed API, since a successful `cdk deploy` only means CloudFormation converged. The deploy logs, the step summary and the uploaded outputs, which anyone who can read the repository can read, show the API token as `(redacted)`
- **Lint tooling** (`npm run lint`), targeting defect classes rather than formatting
- **`npm run deploy` and `npm run destroy`**, which run `cdk deploy` and `cdk destroy` and make sure they end. The CDK CLI can wait forever on one AWS call that never answers ([aws/aws-cdk-cli#2097](https://github.com/aws/aws-cdk-cli/issues/2097)): CloudFormation finished, the CLI did not. When the CLI has been silent for 5 minutes, the wrapper reads the stack status from CloudFormation every 30 seconds and, once the stack has reached a final state, stops the CLI and exits with that result (writing the outputs file itself after a deploy, whether it is given as `--outputs-file`, `-O` or `outputsFile` in `cdk.json`). It watches the region set in `configuration.ts`, where the app deploys, whatever `AWS_REGION` says, and counts a destroy as done only when CloudFormation reports `DELETE_COMPLETE` for that stack. A destroy that fails is retried once, after printing why each resource could not be deleted. After a destroy it deletes the log groups AWS services created outside the stack, and lists the data that was kept with the commands that delete it. It does both with the profile cdk uses (`--profile`, or `profile` in `cdk.json` or `~/.cdk.json`), and only once it has read the stack again as deleted in that account: a stack still there, or one it cannot read, is left alone. The CI deploy action uses it
- **Opt-in data deletion on destroy** (`destroy_data` in `configuration.ts`, default `false`). By default a destroy keeps the data: a final Aurora snapshot, the data lake and Athena results buckets, the Athena workgroup and the Glue database. With `destroy_data: true`, deployed before the destroy, they are deleted with the stack: the buckets are emptied (every object version) and deleted, and Aurora is deleted without a final snapshot. This only happens when the stack itself is deleted, never when CloudFormation replaces a resource or rolls back an update: if the stack status cannot be read at that moment, the data is kept and the destroy lists it, rather than failing the deletion. A very large bucket that cannot be emptied within 45 minutes gets a lifecycle rule that expires its contents, and the deletion completes

### Bug Fixes

- **API token generation could hang stack deployment**: the JWT generator's catch block referenced an undefined variable, so any Secrets Manager failure raised a `ReferenceError` instead of returning a failure status, leaving the custom resource waiting for a response. Found by the new linter on its first run

- **Ingestion data loss under broker backpressure**: The ingestion function acknowledged SQS messages even when the context broker rejected or timed out on the upsert, silently discarding entities. Failed messages are now reported back to SQS individually, so they are retried and eventually dead-lettered instead of dropped
- **AWS IoT presence events skipped**: A single console-originated event (`iotconsole*`) aborted the whole SQS batch, dropping the connectivity status of every remaining Thing in that batch
- **AWS IoT Thing deletion**: Deleting a Thing referenced an undefined variable, so the corresponding entity was never removed from the broker
- **Registry Subscription Manager autoscaling**: Maximum task count was set from the *minimum* capacity parameter, preventing the service from scaling out in the distributed architecture
- Removed a trailing space in the `entityOperations/upsert` query string used by the AWS IoT Thing and Thing Group sync functions
- **Fresh installs failed on Aurora**: AWS no longer offers Aurora PostgreSQL 16.6, so a new deployment of 1.6.0 fails with `Cannot find version 16.6 for aurora-postgresql`. An ordinary minor version is supported for about 18 months. 1.7.0 deploys 16.8, the long-term support minor version of PostgreSQL 16, which AWS supports until 28 February 2029
- **`cdk destroy` left the broker's SQS queues behind**: the cleanup function stopped at the first queue that did not exist, and the names it tried did not match the ones Scorpio creates at runtime (`<topic>-aio-runner`), so no queue was deleted. The next deployment picked them up again with any stale messages. It now deletes every `garnet-scorpiobroker-*` queue, one at a time
- **Deleting the stack took over an hour** (71 minutes measured in us-west-1). When a VPC function is deleted, Lambda releases its network interfaces about 19 minutes later, and CloudFormation waits for that before it deletes the function's security group. Each of the six VPC functions had its own security group (CDK creates one for a function given none), in three nested stacks deleted one after another, so the waits added up. Every Garnet VPC function now uses one security group in the stack deleted last, and the deletion starts by detaching all of them from the VPC at once: Lambda then releases a detached function's interfaces in under a minute. A sweep deletes any interface Lambda leaves behind before the group is deleted. `npm run destroy` now takes 32 to 36 minutes (six measured, in ca-central-1, ap-northeast-1 and us-west-2, both architectures): every nested stack but the broker and the network is gone within 9 minutes, and most of the rest is RDS deleting the proxy, the Aurora writer and the cluster, one after another
- **An AWS call that never answered failed the deployment or the destroy**: the check that follows the data lake buckets (and empties them on a destroy with `destroy_data`) and the sweep of the network interfaces Lambda leaves waited for each AWS call without a time limit, since the AWS SDK sets none. A call that never answered ran the function into its timeout, which CloudFormation reports as a failure at once. Every call is now cut off 10 seconds before the function times out, and the next check carries on. The sweep, which waits up to 40 minutes for Lambda to release its interfaces, tries a check cut off again for 5 minutes more; then the destroy fails and names the interfaces left, instead of ending at 50 minutes on a timeout that gives no reason
- **A passing S3 error failed the deployment**: the check that follows the creation of the data lake buckets threw on any S3 error other than 404, and CloudFormation fails a custom resource on its first error. S3 throttling, an S3 internal error or a dropped connection rolled the whole deployment back. These errors are now checked again, for up to an hour; a refusal (a bucket another account owns, or one in another region) still fails at once
- **The data lake could deploy without its Athena workgroup or Glue database**: the function that creates them logged any error and reported success, so a refused or failed creation went unnoticed until the lake's queries failed. A failure now fails the deployment. A workgroup or database left by an earlier deployment is reused
- **Deployment ordering in the data lake and private subscription stacks**: several resources used a name or permission without a CloudFormation reference to it, so they could be created before it existed or deleted after it was gone. Each now declares the dependency: the Athena workgroup waits for the buckets to be created and verified, both Firehose streams wait for their role policy (Firehose validates the role when the stream is created), and the IoT subscription rule waits for its policy. Dependencies also order deletion in reverse

### Enhancements

- **Ingestion dead letter queue**: Entities the broker rejects after 5 attempts are now retained for 14 days on a dedicated DLQ (`garnet-ingestion-dlq-<region>`) and surfaced on the Garnet Ops dashboard, instead of being lost
- **Aurora PostgreSQL upgraded to 16.8** (from 16.6), in place, on the next deployment, unless the cluster already runs a later 16.x version. AWS's automatic minor version upgrade, on by default, moves a cluster past the version its template names, and RDS refuses to take it back: deployed over a 1.6.0 cluster that AWS had moved to 16.13, a build of 1.7.0 that named 16.11 failed with `Cannot upgrade aurora-postgresql from 16.13 to 16.11` and rolled back (measured). The deployment now reads the cluster's version from RDS before it changes Garnet's, through a custom resource, and deploys the later of the two. A cluster on a later major version than 16 stops the deployment before anything changes
- **Faster startup and scaling of the context broker**: increased the health check grace period so tasks are no longer killed while running Flyway migrations, and reduced ALB deregistration delay from 300s to 30s in both architectures so scaled-in tasks release their database connections promptly. In the distributed architecture this also shortens a destroy: ECS waits out the delay before it stops each service's tasks, and the stack deletion waits for it twice in a row (the services, then the @context server they depend on). Measured in us-west-2, the two waits went from 8.8 minutes each to 4.9 and 4.7, and the destroy from 47 minutes to 36
- **Lambda performance**: raised memory (and therefore CPU) for the ingestion, data lake transform and private notification functions, and enabled HTTP keep-alive plus parallel upserts on the ingestion path
- Standardised all Lambda functions on the Node.js 24 runtime, replacing the variable `NODEJS_LATEST` runtime that could shift between deployments
- Added unit tests for the ingestion function's batch failure handling (`npm test`)
- Unit tests cannot reach AWS: a test run sets aside the AWS settings of whoever runs it (every `AWS_*` environment variable, and the AWS config and credentials files), sends every AWS SDK client to a closed local port and gives it credentials that are valid nowhere, so a fake that does not apply fails the test without calling AWS

### Security

- **Data lake bucket ownership is now verified** (bucket sniping). The data lake and Athena results bucket names are derived from the region and account ID, so another account could create them before a first deployment. Garnet previously treated any bucket with that name as its own: if the other account's bucket policy granted access, the deployment succeeded and Firehose context records and Athena query results were written to a bucket owned by someone else. Garnet now:
  - passes `ExpectedBucketOwner` on every S3 call in the bucket custom resource and fails the deployment with `ForeignBucketError` when either bucket belongs to another account, including when the name is taken between the existence check and creation
  - sets `ExpectedBucketOwner` on the `garnet` Athena workgroup, including existing workgroups
  - denies the Firehose delivery roles any S3 access outside the deploying account (`aws:ResourceAccount`), so delivery stops rather than going to a foreign bucket if the bucket is ever deleted and re-created by another account
  - scopes the bucket custom resource IAM permissions to the two Garnet buckets instead of all buckets
  
  Upgrading re-runs the ownership check once on existing deployments. Existing buckets owned by your account are unaffected. If the upgrade fails with `ForeignBucketError`, the bucket is owned by another account: stop using it and investigate before redeploying
- Updated `axios` in the Lambda layer to 1.21.1: `npm audit` reports no advisory in the layer, which is deployed with the functions. Updated `aws-cdk-lib` to 2.266.0. `npm audit --omit=dev` still flags the `brace-expansion` and `minimatch` copies bundled inside `aws-cdk-lib`, and `aws-cdk-lib` with them: 4 advisories, 2 high and 2 moderate, each a denial of service from a crafted glob or brace pattern. Both libraries run when the app is synthesized, and none of the 26 assets a synthesis deploys contains either. CI's audit allows these 4, each by its advisory ID, for its package, at its path inside `aws-cdk-lib` ([audit.js](.github/scripts/audit.js)): it fails on any other advisory, and warns once npm no longer reports one of the 4
- The data lake and Athena results buckets are now created with default SSE-S3 encryption and all four public access blocks enabled. Hardening is re-applied on each deployment, so buckets created by earlier versions are covered
- Enforced TLS-only access on the ingestion queue and its dead letter queue
- The broker load balancers accept traffic only from inside the VPC. They are internal, but their listeners allowed `0.0.0.0/0`, which also admitted networks connected through peering, Transit Gateway or VPN. Every Garnet caller (the API Gateway VPC link and the ingestion, IoT and subscription functions) runs inside the VPC. If you call the broker load balancer directly from another network, add an ingress rule for it
- The SQS, SNS and private subscription VPC endpoints accept traffic only from inside the VPC. They also allowed `0.0.0.0/0`. Their callers are the broker and the subscription functions, both inside the VPC
- The Firehose delivery roles can no longer delete objects in the data lake bucket. They were granted read and write access, which includes `s3:DeleteObject`; they now have only the permissions Firehose documents for S3 delivery
- Disabled RDS Proxy debug logging, which wrote every SQL statement (including data values) to CloudWatch Logs

### Upgrade Notes

Measured on 1.6.0 deployments upgraded in place (concentrated architecture, ca-central-1). AWS no longer creates 16.6 clusters, so each 1.6.0 deployment measured named the nearest version AWS offers instead (16.8, then 16.9):

- **Aurora keeps a later version AWS has moved it to.** On a 1.6.0 cluster moved to 16.13 (by hand, as AWS's automatic upgrade would), the upgrade to 1.7.0 took 16 minutes, its Aurora step took 32 seconds and restarted nothing, and the 321 broker requests made every 3 seconds during it all returned 200
- **A cluster behind 16.8 is upgraded in place.** While the writer restarts, the broker can fail requests: in a measured minor version upgrade (16.8 to 16.11, by an earlier build of 1.7.0) the writer took 2 minutes, and 1 of 518 broker requests made every 3 to 4 seconds failed (HTTP 500)
- **A failed upgrade does not downgrade Aurora.** CloudFormation leaves the engine version out of the update it makes to roll back (CloudTrail shows the calls), so the cluster keeps any version it was upgraded to, and the next deployment of 1.7.0 reads that version and keeps it. A failed upgrade measured with an earlier build of 1.7.0, rollback included, took 28.5 minutes, and the next deployment 15
- **The database connections alarm is replaced.** It now has a fixed name, `garnet-broker-database-connections-<region>`, so CloudFormation deletes the alarm with the generated name and creates this one. Add again any action you attached to the old alarm
- **The six VPC functions move to one security group**, `garnet-lambda-sg`, and the group CDK had created for each of them is deleted. A rule of yours that names one of the old groups must name the new one
- **Switching an existing stack to blue/green replaces the broker load balancer and its ECS service**, so the broker gets a new internal DNS name. Garnet's own callers are updated in the same deployment, and the stack outputs do not change. The measured switch took 10 minutes, and the 396 broker requests recorded during it all returned 200 (81 seconds went unrecorded, from a fault on the test machine)

## [1.6.0] - 2026-03-18

### Bug Fixes

- **Temporal Query Window Truncation**: Updated Scorpio Broker to fix an issue where temporal queries with `timerel=between` returned only data from the last day of the requested window. The root cause was a default `lastN=50` silently applied when no limit was specified, restricting results to the 50 most recent instances regardless of the time window. See [#11](https://github.com/awslabs/garnet-framework/issues/11).

### Enhancements

- Updated Scorpio Broker to version [6.0.10](https://gallery.ecr.aws/garnet/) based on upstream ScorpioBroker 6.0.1
- Upgraded Quarkus framework to version 3.32.3

### New Features

- **Extended Temporal Query Parameters** *(Scorpio Broker)*: New query parameters available on temporal endpoints:
  - `firstN=N` — returns the N oldest instances (ascending time order), useful for chronological time-series charts
  - `n=N&nOrder=ASC|DESC` — generic N with explicit direction
  - `offsetN=K` — skip K instances within the N window for pagination

## [1.5.2] - 2025-09-26

### Enhancements

- **Dynamic Date Partitioning for Data Lake**: Data lake partitions now use `observedAt` timestamps from NGSI-LD entities instead of ingestion time, enabling ingestion of historical data into the correct hourly partition folders based on actual observation time

## [1.5.1] - 2025-09-17

### Bug Fixes

- Fixed subscription notification duplication issue introduced by the new SQS-based Garnet Private Notification Endpoint feature in version 1.5.0
- Updated Scorpio Broker to version [5.0.94](https://gallery.ecr.aws/garnet/) with subscription processing improvements

## [1.5.0] - 2025-08-18

This version fixes bugs, introduces new features with potential breaking changes, and improves performance. Users can raise issues in the GitHub issues section if any problems occur.

### Performance Optimizations

- Implemented IRI compaction caching to improve temporal query performance
- Enhanced subscription service with type-based entity filtering
 
### Enhancements

- Updated Scorpio Broker to version [5.0.93](https://gallery.ecr.aws/garnet/) with performance and functionality improvements
- Upgraded Quarkus framework to version 3.24.5 with improved stability and performance

### New Features

- **Garnet Private Notification Endpoint**: Added direct SQS integration alongside existing REST API Gateway for improved scalability:
  - Users can now configure `garnet:notification` endpoints for subscription notifications
  - Notifications are sent directly to a dedicated SQS queue using the same AWS IoT Core MQTT topics mechanism for consumption

### Deprecated

- **Smart Data Models Context**: The `context.jsonld` file is deprecated and should no longer be used as it can conflict with NGSI-LD core context.


### Upgrade Notes

- Existing subscriptions continue to work unchanged

## [1.4.3] - 2025-07-18

### Enhancements

- Added CORS preflight support for API Gateway with dedicated OPTIONS method handler

## [1.4.2] - 2025-05-28

### Bug Fixes

- Updated Scorpio Broker to version [5.0.92](https://gallery.ecr.aws/garnet/)
- Fixed context resolution issue affecting transitions between concentrated and distributed architectures
- Improved handling of external context URLs with robust fallback mechanism
- Enhanced error handling and logging for context resolution


## [1.4.1] - 2025-05-20 

This new version includes enhancements to key components, bug fixes, and new integration features.

### Enhancements

- Enhanced the datalake component to transmit normalized entity versions including system attributes, providing more comprehensive data for analysis
- Updated Scorpio Broker to version [5.0.91](https://gallery.ecr.aws/garnet/)
- Improved stability of the subscriptions component
- Added multi-architecture support for seamless transitions between concentrated and distributed deployments: 
    - Implemented intelligent context resolution with configurable fallback mechanism 
    - Ensured backward compatibility for existing subscriptions when changing architectures 
    - Added context caching for improved performance


### New Features

- Added synchronization from AWS IoT to the context broker:
    - The system now listens to AWS IoT Core event messages and automatically updates the context broker
    - Creation, deletion, or updates of AWS IoT Things now trigger corresponding entity changes in the context broker using the AwsIotThing type
    - Similar lifecycle management for AWS IoT Thing Groups creates or updates entities using the AwsIotThingGroup type

 

## [1.4.0] - 2025-02-19 

We've implemented significant architectural changes in this release to improve cost efficiency and scalability. 
The documentation has been updated to reflect these changes and provides detailed guidance on using the new architecture and features.

### Major Changes

- Redesigned Architecture and Stack
    - Complete architectural overhaul
    - New stack implementation
    
- Simplified Architecture Configuration
    - Replaced sizing options with direct choice between Concentrated and Distributed architectures
    - Moved detailed configuration parameters to architecture.ts for better clarity and control

- Context Broker Update
    - Upgraded Scorpio Broker to version ([5.0.90](https://gallery.ecr.aws/garnet/))

- Improved Ingestion Process
    - Eliminated AWS IoT Device Shadow dependency
    - Implemented direct ingestion via deployment-provided queue
    - Added automatic context broker updates using batch operation upsert
    - Delivered more cost-effective and scalable solution

- Database Engine Update
    - Aurora Serverless v2 upgraded to PostgreSQL v16.6

- Streamlined Data Lake Integration
    - Direct Kinesis Firehose integration for data lake delivery
    - Created more efficient data pipeline by removing IoT rule dependency

- API and Data Model Changes
    - Removing the Garnet JSON-LD context
    - Deprecation of IoT API
    - Authorization now enforced with a token (provided as output of CloudFormation stack)
    - JSON-LD context change: AWS IoT thing is now referenced as AwsIotThing


- NGSI-LD Type for Things changed. Now AWS IoT thing is AwsIotThing. 

### Required Actions

Users will need to:
-   Update their ingestion workflows to use the new queue for ingesting
-   Migrate any AWS IoT Device Shadow dependencies

## [1.3.0] - 2024-05-07 

This new version fixes a [bug](https://github.com/ScorpioBroker/ScorpioBroker/issues/556) we had due to the use of SQS in Scorpio Broker for fanning out messages. This led to missing messages in the datalake, the temporal storage and the subscriptions. 

### [1.3.0] - Added 

- SNS for fanning out messages to dedicated SQS queues per service.
- VPC endpoints for SNS and SQS 

### [1.3.0] - Changed 

- Updated Aurora serverless v2 engine version to Postgresql v15.5


## [1.2.0] - 2024-02-23 

This new version fixes some bugs, introduces new features and potential breaking changes. 

### [1.2.0] - Added 

- Distributed architecture. You can now deploy Garnet using the microservice version of Scorpio Broker. 
- T-shirt Sizing for deployment. You can now choose the size of the deployment between Small and Xlarge depending on your workload. 

### [1.2.0] - Changed

- Renames resources (logs, functions)

## [1.1.0] - 2024-02-06

This new version fixes some bugs, introduces new features and potential breaking changes. 

### Added 

- RDS Proxy for the database.  
- Multi-typing support. See [Multi-Typing](https://garnet-framework.tech/docs/how/context-broker#multi-typing) section for information.
- Connectivity status of Things connected using AWS IoT Core. See [Connectivity Status](https://garnet-framework.tech/docs/how/garnet-iot#connectivity-status) for more information. 
- Sync of AWS Iot Things Group Membership with Shadows and the Context Broker. See [Garnet Thing](https://garnet-framework.tech/docs/how/garnet-iot#a-garnet-thing) section for more information. 


### Changed

- Aurora Serverless v2 is now used for the PostgreSQL instead of Amazon RDS. 
- Renamed resources (logs, functions)
- Updated Scorpio Broker to version [4.1.14](https://gallery.ecr.aws/garnet/scorpio)



## [1.0.0] - 2023-11-02

Initial commit of the Garnet Framework.
