import { Arn, ArnFormat, Aws, CfnOutput, CustomResource, Duration, Names, RemovalPolicy, Stack, Token } from "aws-cdk-lib"
import { Parameters } from "../../../../configuration"
import { SecurityGroup, SubnetType, Vpc, Port } from "aws-cdk-lib/aws-ec2"
import { AuroraPostgresEngineVersion, CaCertificate, CfnDBCluster, CfnDBProxyEndpoint, ClusterInstance, Credentials, DatabaseCluster, DatabaseClusterEngine, DatabaseProxy, ParameterGroup, ProxyTarget } from "aws-cdk-lib/aws-rds"
import { Secret } from "aws-cdk-lib/aws-secretsmanager"
import { Architecture, Code, Function, Runtime } from "aws-cdk-lib/aws-lambda"
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs"

import { Construct } from "constructs"
import { deployment_params } from "../../../../architecture"
import { PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam"
import { garnet_broker, garnet_constant, garnet_nomenclature } from "../../../../constants"
import { Alarm, TreatMissingData } from "aws-cdk-lib/aws-cloudwatch"
import { AwsCustomResource, AwsCustomResourcePolicy, PhysicalResourceId, Provider } from "aws-cdk-lib/custom-resources"

/**
 * The Aurora PostgreSQL version Garnet deploys: 16.8, the long-term support
 * minor version of PostgreSQL 16, which AWS supports until the major version's
 * own end of standard support (28 February 2029). An ordinary minor version is
 * supported for about 18 months, after which a new deployment that names it
 * fails: "Cannot find version 16.6 for aurora-postgresql".
 */
export const AURORA_VERSION = AuroraPostgresEngineVersion.VER_16_8

export interface GarnetScorpioDatabaseProps {
    vpc: Vpc
    secret_arn: string
}

export class GarnetScorpioDatabase extends Construct{

    public readonly database_endpoint: string
    // public readonly database_reader_endpoint: string
    public readonly database_port: string
    public readonly sg_proxy: SecurityGroup

    constructor(scope: Construct, id: string, props: GarnetScorpioDatabaseProps) {
        super(scope, id)

        // Check props
        if (!props.vpc){
            throw new Error('The property vpc is required to create an instance of ScorpioDatabase Construct')
        }
        if (!props.secret_arn){
            throw new Error('The property secret_arn is required to create an instance of ScorpioDatabase Construct')
        }
        
        const secret = Secret.fromSecretCompleteArn(this, 'Secret', props.secret_arn)
        const sg_database = new SecurityGroup(this, 'SecurityGroupDatabase', {
            vpc: props.vpc,
            securityGroupName: garnet_nomenclature.garnet_broker_sg_database
        })

        const engine = DatabaseClusterEngine.auroraPostgres({ version: AURORA_VERSION })

        // Parameter Group

        const parameterGroup = new ParameterGroup(this, 'ParameterGroup', { 
            engine,
            // parameters: {
            //     'rds.force_ssl': '0'
            // }
        })

        // Aurora Cluster
        const cluster = new DatabaseCluster(this, 'DatabaseAurora', {
            engine,
            parameterGroup,
            clusterIdentifier: garnet_nomenclature.garnet_db_cluster_id, 
            credentials: Credentials.fromSecret(secret), 
            vpc: props.vpc, 
            securityGroups: [sg_database],
            defaultDatabaseName: garnet_constant.dbname,
            vpcSubnets:{
                subnetType: SubnetType.PRIVATE_ISOLATED
            },
            writer: ClusterInstance.serverlessV2('writer', {
                caCertificate: CaCertificate.RDS_CA_RSA4096_G1
            }), 
            // readers: [ClusterInstance.serverlessV2('reader', {
            //     scaleWithWriter: true,
            //     caCertificate: CaCertificate.RDS_CA_RSA4096_G1
            // })], 
            serverlessV2MinCapacity: deployment_params.aurora_min_capacity!,
            serverlessV2MaxCapacity: deployment_params.aurora_max_capacity!,
            storageType: deployment_params.aurora_storage_type!,
            // A final snapshot is kept on destroy unless the deployment set destroy_data
            removalPolicy: Parameters.destroy_data === true ? RemovalPolicy.DESTROY : RemovalPolicy.SNAPSHOT
        })

        // The cluster's engine version: AURORA_VERSION, or the cluster's own
        // when AWS's automatic minor version upgrade (or its owner) has already
        // moved it past that. RDS refuses a version below the cluster's, which
        // would fail the update of every such deployment (lambda/engineVersion).
        // Read when this resource is created, as on the first deployment of this
        // version over an earlier one, and again whenever the pin changes
        const engine_version_logs = new LogGroup(this, 'EngineVersionFunctionLogs', {
            retention: RetentionDays.ONE_MONTH,
            removalPolicy: RemovalPolicy.DESTROY
        })
        const engine_version_function = new Function(this, 'EngineVersionFunction', {
            functionName: garnet_nomenclature.garnet_utils_engine_version_lambda,
            description: 'Garnet Utils - Function that gives the Aurora engine version to deploy: the pinned one, or the cluster\'s own when later',
            runtime: Runtime.NODEJS_24_X,
            code: Code.fromAsset(`${__dirname}/lambda/engineVersion`),
            handler: 'index.handler',
            timeout: Duration.seconds(60),
            logGroup: engine_version_logs,
            architecture: Architecture.ARM_64
        })
        engine_version_function.node.addDependency(engine_version_logs)
        engine_version_function.addToRolePolicy(new PolicyStatement({
            actions: ['rds:DescribeDBClusters'],
            resources: [Arn.format({ service: 'rds', resource: 'cluster', resourceName: garnet_nomenclature.garnet_db_cluster_id, arnFormat: ArnFormat.COLON_RESOURCE_NAME }, Stack.of(this))]
        }))
        const engine_version_provider_logs = new LogGroup(this, 'EngineVersionProviderLogs', {
            retention: RetentionDays.ONE_MONTH,
            removalPolicy: RemovalPolicy.DESTROY
        })
        const engine_version_provider = new Provider(this, 'EngineVersionProvider', {
            onEventHandler: engine_version_function,
            providerFunctionName: garnet_nomenclature.garnet_utils_engine_version_provider,
            logGroup: engine_version_provider_logs
        })
        engine_version_provider.node.addDependency(engine_version_provider_logs)
        const engine_version = new CustomResource(this, 'EngineVersion', {
            serviceToken: engine_version_provider.serviceToken,
            properties: {
                ClusterIdentifier: garnet_nomenclature.garnet_db_cluster_id,
                PinnedVersion: AURORA_VERSION.auroraPostgresFullVersion
            }
        })
        const cfn_cluster = cluster.node.defaultChild as CfnDBCluster
        cfn_cluster.engineVersion = engine_version.getAttString('EngineVersion')

        // ROLE FOR PROXY
        const role_proxy = new Role(this, 'RoleRdsProxy', {
            roleName: `garnet-rds-proxy-role-${Aws.REGION}`,
            assumedBy: new ServicePrincipal("rds.amazonaws.com")
        })
        secret.grantRead(role_proxy)

        // SECURITY GROUP FOR PROXY 
        const sg_proxy = new SecurityGroup(this, 'SecurityGroupProxyDatabase', {
            vpc: props.vpc,
            securityGroupName: garnet_nomenclature.garnet_broker_sg_rds,
            allowAllOutbound: true
        })

        sg_database.addIngressRule(sg_proxy, Port.tcp(5432))
        this.sg_proxy = sg_proxy

        // RDS Proxy
        const rds_proxy = new DatabaseProxy(this, 'RdsProxy', {
            dbProxyName: garnet_nomenclature.garnet_proxy_rds,
            proxyTarget: ProxyTarget.fromCluster(cluster),
            secrets: [secret],
            maxConnectionsPercent: 100,
            // Debug logging writes every SQL statement to CloudWatch. Enable it only
            // while troubleshooting: it is costly at ingestion volume and logs data values.
            debugLogging: false,
            vpc: props.vpc,
            idleClientTimeout: Duration.minutes(5), 
            requireTLS: false,
            role: role_proxy,
            securityGroups: [sg_proxy]
        })

        rds_proxy.node.addDependency(cluster)

        // // RDS Read OnlyProxy
        // const readOnlyEndpoint = new CfnDBProxyEndpoint(this, 'RdsProxyReadOnlyEndpoint', {
        //     dbProxyEndpointName: `${garnet_nomenclature.garnet_proxy_rds}-readonly`,
        //     dbProxyName: rds_proxy.dbProxyName,
        //     targetRole: 'READ_ONLY',
        //     vpcSubnetIds: props.vpc.privateSubnets.map(subnet => subnet.subnetId),
        //     vpcSecurityGroupIds: [sg_proxy.securityGroupId]
        // })


        // Add CloudWatch alarms for key metrics
        new Alarm(this, 'DatabaseConnectionsAlarm', {
            alarmName: `garnet-broker-database-connections-${Aws.REGION}`,
            alarmDescription: 'Garnet Broker - Aurora connection count is approaching the limit for the current ACU capacity. Attach an SNS action to be notified.',
            metric: cluster.metricDatabaseConnections(),
            threshold: 900,  // 90% of max connections
            evaluationPeriods: 3,
            datapointsToAlarm: 2,
            treatMissingData: TreatMissingData.NOT_BREACHING
        })

        this.database_endpoint = rds_proxy.endpoint
        // this.database_reader_endpoint = readOnlyEndpoint.attrEndpoint
        this.database_port = `${Token.asString(cluster.clusterEndpoint.port)}`

        new CfnOutput(this, 'database_proxy_endpoint', {
           value: this.database_endpoint
    
        })
        new CfnOutput(this, 'database_port', {
            value: this.database_port
        })
       


    }
}