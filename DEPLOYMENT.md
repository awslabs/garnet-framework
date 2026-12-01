# Deploying Garnet

How Garnet is built, tested, deployed and rolled back.

- [Pipeline](#pipeline)
- [Environments](#environments)
- [Deployment strategies](#deployment-strategies)
- [The database constraint](#the-database-constraint)
- [Rollback](#rollback)
- [Cost](#cost)
- [Local development](#local-development)
- [Setting up the pipeline](#setting-up-the-pipeline)
- [Known limitations](#known-limitations)

## Pipeline

Two workflows, both defined in [.github/workflows/](.github/workflows/) so the build changes in the same pull request as the code it builds.

**CI** ([ci.yml](.github/workflows/ci.yml)) runs on every pull request and on pushes to `main` and `dev`. Each stage gates the next, cheapest first:

| Stage | What it does | Fails the build on |
| --- | --- | --- |
| Lint | `eslint` over CDK TypeScript and Lambda JavaScript | Undefined variables, unreachable code |
| Typecheck | `tsc --noEmit` | Any type error |
| Unit tests | `jest`, no network or AWS calls | A failing assertion |
| Security scan | `npm audit` on the dependencies Garnet runs, `gitleaks` over the whole history | An advisory other than the four allowed, or a secret in any commit |
| Synth | `cdk synth` for **both** architectures | A template that will not synthesize |

The audit covers the two dependency trees Garnet runs: the root without its dev dependencies, which synthesizes the stack, and the Lambda layer, which is deployed with the functions. Any advisory in them fails the build, except one listed in `ALLOWED` in [audit.js](.github/scripts/audit.js): each is allowed by its advisory ID, for its package, at its path, so the same advisory anywhere else fails the build. None is allowed today. Once npm stops reporting an allowed advisory, the job warns that its exception can be removed. `npm audit` alone cannot set an advisory aside, which is why the script reads its report instead. Advisories in the dev-only tooling, such as `jest` or `eslint`, are reported without failing the build. `package.json` overrides two of them with patched versions their parents do not ask for yet: `glob`, which jest asks for at `^13`, and the `minimatch` of `test-exclude`, which jest's coverage uses, at `^10`. Remove an override once its parent asks for a patched version.

The secret scan runs gitleaks 8.30.1 from its GitHub release, only if the archive has the SHA-256 pinned in [ci.yml](.github/workflows/ci.yml). It reads every commit in the history of the one being checked, so a secret committed in any of them fails the build, even after a later commit removed it. That includes what a merge commit alone adds, such as a line written while resolving a conflict, which is in neither parent: `git log` shows no diff for a merge unless asked, so the scan reads each merge as its diff from its first parent. Its rules, in [.gitleaks.toml](.gitleaks.toml), are the gitleaks defaults with one exception: the fake token a test holds, allowed by its exact value. A real secret it finds stays in the history: rotate it, then list the fingerprint gitleaks prints for it in `.gitleaksignore`, or every later build fails on it.

Synth runs as a matrix over `concentrated` and `distributed` because both are supported configurations. The synthesized cloud assembly is uploaded as an artifact, kept 14 days, to read the templates a change produces. CD does not deploy it: CI synthesizes `configuration.ts` as committed, in the region set there, while each environment deploys with its own region, architecture and strategy. CD synthesizes again from the same commit, with the dependencies installed from the same lockfiles (`npm ci`).

**CD** ([cd.yml](.github/workflows/cd.yml)) is continuous *delivery*, and runs only in a repository that turns it on (step 7 of [Setting up the pipeline](#setting-up-the-pipeline)): until then every CD job is skipped, and a push to `main` deploys nothing. A merge to `main` deploys to `dev` automatically. `stage` and `prod` each wait on a GitHub Environment approval, because the broker is stateful and there is one Aurora cluster per environment — a bad release is not free to undo. Use the `workflow_dispatch` trigger to deploy a single environment without walking the whole ladder.

Authentication is OIDC role assumption via `aws-actions/configure-aws-credentials`. Credentials are minted per run and expire with it; there are no long-lived access keys in the repository or in GitHub secrets. See [Setting up the pipeline](#setting-up-the-pipeline).

After every deploy, [smoke-test.js](.github/scripts/smoke-test.js) calls the deployed API. This matters because a green `cdk deploy` only means CloudFormation converged — it does not mean the broker answers NGSI-LD requests. The smoke test checks that the version endpoint reports every broker container healthy, that an entity query traverses API Gateway → VPC link → ALB → broker → Aurora, and that the authorizer rejects a forged token.

Anyone who can read the repository can read the deploy logs, the step summary and the uploaded outputs: for a public repository, or a fork of one, that is anyone signed in to GitHub. They show the API token as `(redacted)` ([redact-outputs.js](.github/scripts/redact-outputs.js)). Read it from the stack:

```bash
aws cloudformation describe-stacks --stack-name Garnet \
  --query "Stacks[0].Outputs[?OutputKey=='GarnetApiToken'].OutputValue" --output text
```

## Environments

Each environment is a separate AWS account (or at minimum a separate region), holding one `Garnet` stack. Environment-specific settings live in GitHub Environment variables rather than in the repository:

| Variable | Example | Notes |
| --- | --- | --- |
| `AWS_REGION` | `eu-west-1` | Must be a region Garnet supports (see `azlist` in [constants.ts](constants.ts)) |
| `GARNET_ARCHITECTURE` | `concentrated` | Must match the architecture already deployed in that account |
| `GARNET_DEPLOYMENT_STRATEGY` | `rolling` | `rolling` or `bluegreen` |
| `AWS_DEPLOY_ROLE_ARN` (secret) | `arn:aws:iam::…:role/garnet-deploy` | Role assumed via OIDC |

One variable is set on the repository instead: `GARNET_CD_ENABLED`, which turns CD on (step 7 of [Setting up the pipeline](#setting-up-the-pipeline)).

Garnet is configured by editing [configuration.ts](configuration.ts), not by environment variables, so the pipeline rewrites that file before synth using [apply-configuration.js](.github/scripts/apply-configuration.js). That script refuses an unknown value or an unsupported combination rather than silently deploying the default — a wrong architecture would replace the load balancer.

> **Changing `GARNET_ARCHITECTURE` on an existing environment is not a routine deploy.** It replaces the load balancer and the broker's internal DNS name. Treat it as a migration.

## Deployment strategies

Set per environment with `GARNET_DEPLOYMENT_STRATEGY`, or locally in [configuration.ts](configuration.ts).

### Rolling (default)

ECS replaces tasks in place. Every broker service has a **deployment circuit breaker** with rollback enabled, so a release whose tasks cannot start is detected and reverted automatically instead of retrying until it times out.

Works with both architectures. This is the only safe choice for a release carrying a database migration — see below.

### Blue/green (opt-in, concentrated only)

Native ECS blue/green — no CodeDeploy. On deploy:

1. ECS starts a second ("green") task set alongside the running ("blue") one.
2. Green registers in its own target group, and the **internal test listener** (`deployment_test_listener_port`, default `8080`) moves to it. Production traffic is still entirely on blue.
3. ECS then shifts the production listener rule to green. Garnet configures no lifecycle hook, so nothing holds the release between the two moves: in the two measured releases production followed the test listener 17 and 18 seconds later.
4. Blue is retained for `deployment_bake_time_minutes` (default 10). During the bake, rolling back is a listener swap rather than a redeploy.

```
                    ┌─────────► blue  target group ──► current task set
ALB :80   (prod rule)┤
                    └ (after shift) green target group ──► new task set

ALB :8080 (test rule) ─────────► green target group   ← moves first, seconds before :80
```

Blue and green are roles, not fixed target groups. Each release registers in whichever of `garnet-broker-blue` and `garnet-broker-green` production is not using, so the production rule forwards to `garnet-broker-blue` after one release and to `garnet-broker-green` after the next.

To test a release on the test listener before it takes production traffic, add an ECS lifecycle hook at the `POST_TEST_TRAFFIC_SHIFT` stage (`addLifecycleHook` on the service in CDK). ECS invokes the hook's Lambda function and shifts production only once it succeeds; the function must finish, or answer `IN_PROGRESS`, within 15 minutes. The test listener is internal to the VPC, so whatever tests it runs inside the VPC: the hook function, a self-hosted runner, or a CodeBuild project in the private subnets.

**Blue/green is rejected for the distributed architecture.** Each of the 8 services there registers in two or three target groups (its own routes plus the shared `/q/*` diagnostics route), and ECS shifts only the target group carrying the alternate-target configuration. The rest would keep pointing at the retired task set, so during a bake `/q/*` would report a different version than the one serving traffic. CDK synthesizes that without complaint, so the construct throws instead. Use rolling; the circuit breaker still gives you automatic rollback.

## The database constraint

**Read this before enabling blue/green.**

Blue and green task sets share **one Aurora cluster**. The broker tier is stateless, but it is not self-contained.

The all-in-one and at-context-server containers run Flyway at startup (`QUARKUS_FLYWAY_MIGRATE_AT_START: "true"`). If a Scorpio release carries a schema migration, green migrates the shared schema — and blue, your rollback target, is now running against a schema it was not built for. **The rollback is no longer safe, which defeats the purpose of blue/green.**

Consequences:

- For a Scorpio image bump that includes a migration, use **rolling** and accept a short window where both schema versions are in play, or take a maintenance window.
- Blue/green is appropriate for changes that do not touch the schema: Lambda code, IAM, dashboards, autoscaling and sizing, API configuration.
- Both task sets also consume the **same** `garnet-scorpiobroker-*` SQS queues. During a bake both pull notifications and temporal writes. That is tolerable because the upserts are idempotent, but it means green is not fully isolated: a bad green build can affect shared state before any HTTP traffic shifts to it. A test on the test listener exercises green's API, not its queue side effects.

Aurora itself is not blue/green. CDK has no managed RDS Blue/Green Deployments support, so an engine version change is applied in place with a brief failover, independent of the ECS strategy. Garnet never asks for a version below the cluster's own: before it changes its Aurora version, the deployment reads the cluster's from RDS and deploys the later of the two, since AWS's automatic minor version upgrade can move a cluster ahead of its template and RDS refuses to go back.

## Rollback

| Situation | What happens / what to do |
| --- | --- |
| Tasks fail to start, rolling | The circuit breaker rolls the service back, then CloudFormation rolls the stack back. Measured: back to the previous state 27 minutes after the deployment started, with the service on half its tasks for 17 of them |
| Tasks fail to start, blue/green | Production never moves to the new task set. The circuit breaker rolls the deployment back, then CloudFormation rolls the stack back: 23 minutes measured, every request answered |
| A resource fails during a deployment | CloudFormation rolls the whole stack back: 28.5 minutes measured for an upgrade from 1.6.0. Aurora keeps a version it was upgraded to |
| Regression found during the bake (blue/green) | Roll back the ECS deployment; traffic returns to the retained blue task set |
| Regression found after the bake expired | Re-deploy the previous commit. `main` is the source of truth, so revert the merge and let CD run |
| Bad Lambda or infrastructure change | Revert the commit; CloudFormation restores the previous state |
| Schema migration already applied | Not automatically recoverable. Restore from the Aurora snapshot or apply a compensating migration |

Keeping `main` deployable is what makes the third row work. If a commit breaks CI, push the fix immediately or revert to unblock everyone else.

## Cost

Steady-state Fargate cost, us-east-1 on-demand ($0.04048 per vCPU-hour, $0.004445 per GB-hour), at the defaults in [architecture.ts](architecture.ts):

| Configuration | Tasks | Fargate compute |
| --- | --- | --- |
| Concentrated (1 vCPU / 4 GB, min 2 tasks) | 2 | ~$85/month |
| Distributed (8 services × min 2 tasks) | 16 | ~$680/month |

Plus, in both cases: ALB ~$16/month base plus LCUs, Aurora Serverless v2 from the configured minimum ACU, NAT gateway, VPC endpoints, and CloudWatch.

Blue/green runs a second task set, but **only for the bake window**, not continuously:

| Bake | Deploys/month | Extra cost (concentrated) |
| --- | --- | --- |
| 10 min | 4 | ~$0.08 (+0.1%) |
| 10 min | 20 | ~$0.39 (+0.5%) |
| 30 min | 20 | ~$1.17 (+1.4%) |

The compute cost of blue/green is therefore negligible. Two second-order effects matter more: double the task count means double the broker connection pools against Aurora for the bake duration, which can push ACU usage up; and the extra target group and listener add LCU capacity units. Neither changes the order of magnitude.

## Local development

```bash
npm install                # installs root + Lambda layer dependencies
npm run lint               # what CI gates on
npm run typecheck
npm test
npm run synth              # cdk synth, no AWS credentials needed
npm run audit:deploy       # CI's npm audit, with the four advisories it allows
```

`npm run synth` needs no credentials, which makes it the fastest way to check an infrastructure change. Deploying does, with credentials for the target account:

```bash
npm run deploy    # cdk deploy --all
npm run destroy   # cdk destroy --all --force
```

Use these rather than `npx cdk deploy` or `npx cdk destroy`. The CDK CLI can wait forever on one AWS call that never answers ([aws/aws-cdk-cli#2097](https://github.com/aws/aws-cdk-cli/issues/2097)), after CloudFormation has finished. The wrapper ([scripts/garnet-cdk.js](scripts/garnet-cdk.js)) watches the CLI: after 5 minutes without output (`GARNET_CDK_SILENCE_SECONDS`) it reads the stack status every 30 seconds, and once CloudFormation reports a final state it stops the CLI and exits with that result, writing the outputs file itself after a deploy (`--outputs-file`, `-O`, or `outputsFile` in `cdk.json`). It watches the region in `configuration.ts`, which is where the app deploys, even if `AWS_REGION` says otherwise. A destroy that fails is retried once, after printing why each resource could not be deleted. Extra arguments are passed to cdk, for example `npm run deploy -- --profile dev`. The wrapper makes its own AWS calls with the profile cdk uses: `--profile`, else `profile` in the project's `cdk.json`, else in `~/.cdk.json`. After a destroy it reads the stack again in that account, and deletes the log groups AWS services left and lists the data kept only if the stack reads as deleted there.

`npm run destroy` takes 32 to 36 minutes (six measured, both architectures). Every nested stack except the broker and the network is gone within 9 minutes; RDS then deletes the proxy, the Aurora writer and the cluster one after another, which is most of the time. What it does with the data depends on `destroy_data`, as deployed:

| | `destroy_data: false` (default) | `destroy_data: true` |
| --- | --- | --- |
| Aurora | final snapshot kept (billed until you delete it) | deleted, no snapshot |
| Data lake and Athena results buckets | kept | emptied, every object version, and deleted |
| Athena workgroup `garnet`, Glue database `garnetdb` | kept | deleted |

`destroy_data` takes effect when it is deployed: set it, run `npm run deploy`, then `npm run destroy`. After the destroy, the wrapper lists what was kept, with the command that deletes each item. The data is only deleted when the stack itself is deleted, never when CloudFormation replaces a resource or rolls back an update; if the stack status cannot be read at that moment, the data is kept and listed. A bucket too large to empty within 45 minutes gets a lifecycle rule that expires its contents within a day or two, and the destroy completes.

A deployment after a destroy that kept the data uses the buckets, the Athena workgroup and the Glue database again, as they are. Aurora starts empty: Garnet does not restore the snapshot.

## Setting up the pipeline

One-time, per AWS account:

1. **Create the OIDC provider** for `token.actions.githubusercontent.com` in the account (once per account).
2. **Create the deploy role** with a trust policy restricted to this repository, and ideally to the specific environment. Restrict the `sub` claim — a wildcard would let any branch in any repository assume it:
   ```
   "token.actions.githubusercontent.com:sub": "repo:<org>/<repo>:environment:prod"
   ```
3. **Grant the role permissions.** CDK deploys via CloudFormation; the simplest correct setup is to let it assume the CDK bootstrap roles rather than granting broad permissions directly.
4. **Bootstrap CDK** in the account and region: `npx cdk bootstrap aws://<account>/<region>`.
5. **Create the GitHub Environments** (`dev`, `stage`, `prod`), add the variables from [Environments](#environments), and add required reviewers to `stage` and `prod`. The approval gate is configured on the Environment, not in the workflow.
6. **Protect `main`**: require the `CI` status check. It aggregates every CI job, so branch protection does not need updating when a job is added.
7. **Turn CD on**, last: set the repository variable `GARNET_CD_ENABLED` to `true` (*Settings → Secrets and variables → Actions → Variables*). It has to be a repository or organization variable: GitHub evaluates a job's `if` before the job starts, and makes an Environment's variables available only once a job using it has.

Until step 7, a push to `main` runs CD and every job of it is skipped. Turn CD on only once the Environments exist with their reviewers. A job that names an Environment the repository does not have creates it, and, as GitHub documents, "the newly created environment will not have any protection rules or secrets configured": `stage` and `prod` would then deploy without approval, with any secret and variables set for the whole repository. Keep the deploy role's secret and the other variables on each Environment, not on the repository, so that a missing Environment stops its deploy at the credentials step.

## Verification status

1.7.0 was verified on live deployments, not only through synthesis:

| Region | Architecture | Deployed as |
| --- | --- | --- |
| `ca-central-1` | concentrated | 1.6.0, upgraded in place, then switched to blue/green |
| `us-west-2` | distributed | 1.7.0, a new deployment |
| `ap-northeast-1` | concentrated | 1.7.0, a new deployment |
| `ca-central-1` | concentrated | 1.6.0 on a cluster moved to Aurora 16.13, upgraded in place, then destroyed keeping its data |
| `us-west-2` | distributed | 1.7.0 with `destroy_data`, a new deployment, then destroyed |

The first three used a build of 1.7.0 that named Aurora 16.11. The last two used the release as it ships, which differs from that build in how it sets Aurora's version and in CI. All run Scorpio 6.0.10. Through each deployment below an entity was read through the API every 3 to 4 seconds; the request counts are those reads.

**A failed upgrade from 1.6.0.** With a resource made to fail during the upgrade, CloudFormation rolled the stack back to 1.6.0 in 28.5 minutes, update included. 1 of the 518 requests failed (HTTP 500), during the 2 minutes the Aurora writer restarted for its upgrade, and Aurora stays on 16.11, the version that build upgraded it to, after the rollback (see the upgrade notes in the [change log](CHANGELOG.md)). The six VPC functions kept their VPC configuration throughout, and no network interface was left behind.

**The upgrade from 1.6.0**, run next on the rolled-back stack: 15 minutes, and all 282 requests returned 200. Aurora's step was a 32-second no-op, since the failed attempt had already upgraded it. Every live test that failed on 1.6.0 passes on 1.7.0.

**Upgrades over a cluster AWS has moved ahead.** The second 1.6.0 deployment in `ca-central-1` named Aurora 16.9, since AWS no longer creates 16.6, and its cluster was then moved to 16.13 by hand, as AWS's automatic minor version upgrade does: 100 seconds, during which 1 of 39 requests failed (HTTP 500). Three deployments followed. CloudTrail recorded the `ModifyDBCluster` call CloudFormation made in each (`aws cloudtrail lookup-events --lookup-attributes AttributeKey=EventName,AttributeValue=ModifyDBCluster`):

| Deployment | What CloudFormation asked of RDS | Result |
| --- | --- | --- |
| The build of 1.7.0 that named 16.11 | `engineVersion: 16.11` | Refused: `Cannot upgrade aurora-postgresql from 16.13 to 16.11`. Back on 1.6.0 after 9 minutes, all 178 requests returned 200, and the cluster stayed on 16.13 |
| 1.6.0 again, with Aurora's maximum capacity changed | the capacity, and no engine version | Succeeded |
| 1.7.0 as it ships | `engineVersion: 16.13`, the version the custom resource read from the cluster | Succeeded in 16 minutes, and all 321 requests returned 200. The Aurora step took 32 seconds and restarted nothing |

The second deployment shows that CloudFormation compares a template's engine version with the previous template's, not with the cluster's: a version the template leaves unchanged is never sent. So the version needs reading only when Garnet's changes. That deployment's capacity change made CloudFormation restart the writer (`RebootDBInstance` in CloudTrail), and 1 of its 193 requests timed out; the 1.7.0 deployment kept the same capacity, as an upgrade that changes nothing else would. On the upgraded stack, anonymous and forged-token calls were refused, an entity was created, read back and found by a geospatial query, the entity written under 1.6.0 was still there, and the repository's smoke test passed. Deploying the same 1.7.0 again took 67 seconds and touched no database resource. The stack was then destroyed in 32 minutes, keeping its data: what was left was what the destroy listed, the Aurora snapshot, the two data lake buckets, the Athena workgroup and the Glue database.

**A new deployment of 1.7.0 as it ships** (`us-west-2`, distributed, with `destroy_data`): 42 minutes. Its custom resource found no cluster and deployed 16.8. The same checks passed, then `npm run destroy` took 35 minutes and left nothing Garnet had made.

**Switch to blue/green.** 10 minutes. CloudFormation created the new load balancer and service while the old pair served traffic, moved Garnet's callers to them, then deleted the old pair. The 396 requests recorded all returned 200; 81 seconds went unrecorded, from a fault on the test machine.

**Blue/green release** (a task definition change, default settings):

| Time (UTC) | Event |
| --- | --- |
| 09:02:01 | ECS starts the deployment |
| 09:03:07 | 4 tasks running: green next to blue |
| 09:03:30 | the test listener `:8080` moves to green |
| 09:03:47 | the production listener `:80` moves to green, 17 seconds later |
| 09:14:04 | the 10-minute bake ends; 4 tasks ran for a desired count of 2 until then |
| 09:14:26 | deployment successful, blue draining |
| 09:17:53 | deployment complete |

The listener times are those of ECS's `ModifyRule` calls in CloudTrail (`aws cloudtrail lookup-events --lookup-attributes AttributeKey=EventName,AttributeValue=ModifyRule`); the others are the first of the samples, taken about every 22 seconds, to show the change. `npm run deploy` took 17 minutes, and all 314 requests returned 200.

**Blue/green release whose image does not exist.** Green's tasks failed to start three times, and the circuit breaker rolled the deployment back 17 minutes after it started. Neither listener moved and blue kept its 2 tasks: all 447 requests returned 200. CloudFormation then rolled the stack back, 23 minutes after the update began. Its update of the service back to the previous task definition took 38 seconds and started no second deployment.

**Rolling release whose image does not exist** (`us-west-2`, the query manager service). The circuit breaker rolled the service back after three failed starts, and the stack was back to its previous state 27 minutes after the deployment started. All 448 requests returned 200, but the service ran on 1 of its 2 tasks for 17 minutes (see [Known limitations](#known-limitations)).

**The released code, deployed last in each region.** The functional, IoT, private subscription and ingestion dead letter queue tests pass, the deployed functions carry the final fixes, and the checks found no failed resource, detached network interface or alarm left under its old name.

**Destroys.** `npm run destroy` took 34 minutes in `ca-central-1`; 36, then 32 in `ap-northeast-1`, the second after a deployment over the data the first kept; and 36 in `us-west-2` (distributed, `destroy_data: true`), down from 47 before the deregistration delay of the distributed services was reduced. The 47-minute destroy also emptied the data lake buckets of 1,924 objects and deleted them. Each destroy that kept the data listed it, and the commands it printed deleted it. After each destroy no other Garnet resource was left: no function, network interface, security group, log group, queue or alarm. The IoT event configuration stays as Garnet set it (see [Known limitations](#known-limitations)).

**Checking the strategy from the CLI.** AWS CLI versions whose ECS model predates blue/green leave `strategy` and `bakeTimeInMinutes` out of `describe-services` output. Version 2.27.45 shows neither, while the response it received (visible with `--debug`) holds `"strategy":"BLUE_GREEN"` and `"bakeTimeInMinutes":10`. Update the CLI before relying on those fields, or check for the weighted forward action on the production listener rule.

## Known limitations

Verified constraints, not speculation:

- **Blue/green is concentrated-only.** Explained above; enforced with a clear error.
- **Blue/green is unsafe for schema-changing releases.** Shared Aurora cluster.
- **Switching strategy changes resource topology.** The rolling path uses `ApplicationLoadBalancedFargateService`; blue/green builds the ALB explicitly, because that pattern does not accept a deployment strategy and attaches its target group as the listener default action rather than as a rule. Flipping the strategy on an existing stack replaces the load balancer and the ECS service, so the broker gets a new internal DNS name. The two paths use different physical names (`garnet-broker-alb-concentrated` and `garnet-broker-all-in-one-service` for rolling, `garnet-broker-alb-bluegreen` and `garnet-broker-all-in-one-bluegreen-service` for blue/green), so CloudFormation creates the new pair while the old one still serves traffic and removes the old pair afterwards. A switch from rolling to blue/green on a live stack took 10 minutes, and the 396 API requests recorded during it all returned 200. Plan it like an architecture change, not a config tweak.
- **The blue/green test listener is not reachable from GitHub-hosted runners.** It is internal to the VPC by design, so the pipeline cannot exercise it without a runner inside the VPC.
- **Whether Scorpio tolerates two versions against one schema concurrently is an upstream property**, not something this framework controls. That assumption underpins the whole broker-tier design. The verification above used one Scorpio version on both task sets, so it does not test two Scorpio versions running concurrently.
- **A first deployment takes 36 to 43 minutes** (36 measured for the concentrated architecture, 42 and 43 for the distributed one). About half of it is RDS creating the Aurora writer, the RDS proxy and the proxy's target group, one after another: 22 of the 43 minutes. Subsequent broker-only deployments take roughly 15-20 minutes including the bake (17 measured for a blue/green release).
- **A failed rolling release runs the service on half its tasks until it is rolled back.** Rolling deployments keep 50% of the desired tasks healthy (`minHealthyPercent: 50`, as in 1.6.0), so ECS stops one of the 2 tasks as soon as the deployment starts. When the new task cannot start, the service runs on 1 task until the circuit breaker rolls it back: 17 minutes measured. Blue/green keeps all of blue's tasks.
- **A destroy leaves the AWS IoT event configuration as Garnet set it**, as 1.6.0 did. Garnet turns on the registry events for things, thing groups, group membership, group hierarchy, policies and certificates, for the whole account and region (`aws iot describe-event-configurations`), and a destroy does not turn them off. If nothing else in the account uses them, turn them off with `aws iot update-event-configurations`.
- **An automatic minor version upgrade that AWS completes during a deployment changing Garnet's Aurora version fails that deployment.** The cluster's version is read seconds before the cluster is updated. An upgrade finished in between leaves the version sent below the cluster's, and RDS refuses it. The deployment then rolls back without changing Aurora's version, and the next one reads the new version. This follows from the order of the two steps and has not been observed. AWS applies these upgrades in the cluster's maintenance window, so deploy outside it.
- **A destroy keeps the data by default.** See [Local development](#local-development) for `destroy_data` and what is kept. The CDKToolkit bootstrap stack is never deleted.
