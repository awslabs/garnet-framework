# Change Log

All notable changes to the Garnet Framework will be documented in this file. 

## [1.7.1] - 2026-12-01

This version fixes bugs and updates the dependencies to fix all known security advisories.

### Bug Fixes

- Fixed the data lake dropping the records it could not read. They are now kept in the data lake bucket under `type=processing-failed/`
- Fixed the blue/green description in `configuration.ts`: production traffic follows the test listener within seconds, unless an ECS lifecycle hook is added

### Enhancements

- Updated aws-cdk-lib to version 2.278.0 and the AWS CDK CLI to version 2.1149.0
- Updated the development dependencies to fix all known security advisories

## [1.7.0] - 2026-11-30

This version improves deployment reliability and safety, fixes bugs, and upgrades the database. Read the upgrade notes before upgrading an existing deployment. Users can raise issues in the GitHub issues section if any problems occur.

### Bug Fixes

- Fixed new deployments failing because Aurora PostgreSQL 16.6 is no longer available
- Fixed the ingestion dropping entities when the broker was busy. They are now retried
- Fixed AWS IoT synchronization: one event could skip the status of other Things, and deleting a Thing did not delete its entity
- Fixed the Registry Subscription Manager not scaling out in the distributed architecture
- Fixed API token generation that could hang the deployment
- Fixed `cdk destroy` leaving the broker SQS queues behind
- Fixed deployments and destroys that could fail on a slow AWS call or create resources in the wrong order
- Fixed the data lake deploying without its Athena workgroup or Glue database

### Enhancements

- Upgraded Aurora PostgreSQL to version 16.8, in place. A cluster already on a later 16.x version keeps its version
- Reduced the stack destroy time from over an hour to about 35 minutes
- Improved the broker startup and scale-in time
- Improved the ingestion performance, and increased the memory of the ingestion, data lake and notification functions
- Added an ingestion dead letter queue, `garnet-ingestion-dlq-<region>`, that keeps the entities the broker rejects for 14 days
- Updated all Lambda functions to Node.js 24
- Updated aws-cdk-lib to version 2.266.0 and axios to version 1.21.1
- Added unit tests (`npm test`) and lint (`npm run lint`)
- Improved security:
    - Data lake buckets are encrypted, block public access, and are checked to belong to your account
    - Broker load balancers and VPC endpoints accept traffic only from inside the VPC
    - Ingestion queues require TLS
    - Narrowed the permissions of the data lake delivery roles
    - Disabled the RDS Proxy debug logging

### New Features

- **Deployment Circuit Breakers**: A broker release that cannot start is rolled back automatically
- **Blue/Green Deployments**: Opt-in blue/green deployments for the concentrated architecture, set with `deployment_strategy` in `configuration.ts`. Rolling deployments remain the default. See [DEPLOYMENT.md](./DEPLOYMENT.md)
- **Data Deletion on Destroy**: With `destroy_data: true` in `configuration.ts`, destroying the stack also deletes its data. By default the data is kept
- **Deploy and Destroy Scripts**: `npm run deploy` and `npm run destroy` run the CDK deploy and destroy, and make sure they complete
- **CI/CD Pipelines**: GitHub Actions workflows for tests and deployments. Deployments stay disabled until the repository variable `GARNET_CD_ENABLED` is set. See [DEPLOYMENT.md](./DEPLOYMENT.md)

### Upgrade Notes

- Aurora PostgreSQL is upgraded in place. The broker can fail a few requests while the database restarts
- If the upgrade fails with `ForeignBucketError`, a bucket with the Garnet name belongs to another AWS account. Check it before deploying again
- The database connections alarm is renamed. Add again any action attached to it
- Lambda functions in the VPC now share one security group, `garnet-lambda-sg`. Update any rule that refers to the previous groups
- Switching an existing deployment to blue/green replaces the broker load balancer and ECS service. The stack outputs do not change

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
