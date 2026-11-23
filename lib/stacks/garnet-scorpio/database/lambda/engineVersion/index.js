/**
 * The engine version to deploy the Aurora cluster with: the one Garnet pins,
 * or the cluster's own when it already runs a later minor version.
 *
 * CloudFormation sends the template's EngineVersion to RDS whenever it changes
 * from one deployment to the next, and RDS refuses a version below the
 * cluster's: "Cannot upgrade aurora-postgresql from 16.13 to 16.8" (measured).
 * A cluster runs a later version than its template names once AWS's automatic
 * minor version upgrade has moved it, or its owner has. Its own version, sent
 * instead, is a change RDS accepts and does nothing with (measured).
 */
const { RDSClient, DescribeDBClustersCommand } = require('@aws-sdk/client-rds')
// More attempts than the SDK's 3, against throttling: a refused read fails the deployment
const rds = new RDSClient({ maxAttempts: 8 })
// The RDS call is cut off this long before the function times out, so that a
// call nothing answers fails with its reason instead of a timeout
const CUTOFF_MS = Number(process.env.CUTOFF_MS || 10 * 1000)

const untilCutoff = (context) => {
    if (!context || typeof context.getRemainingTimeInMillis !== 'function') return {}
    const left = context.getRemainingTimeInMillis()
    return { abortSignal: AbortSignal.timeout(Math.max(left - CUTOFF_MS, Math.floor(left / 2))) }
}

/** [major, minor] of an Aurora PostgreSQL version such as 16.8 */
const parse = (version) => {
    const match = /^(\d+)\.(\d+)$/.exec(String(version))
    if (!match) throw new Error(`${version} is not an Aurora PostgreSQL version this reads (major.minor)`)
    return [Number(match[1]), Number(match[2])]
}

/**
 * The version to deploy: the pinned one, unless the cluster runs a later minor
 * version of the same major. Compared as numbers: as text, 16.10 sorts before 16.8.
 * A cluster on an earlier major is upgraded to the pin, as it always was. One on
 * a later major cannot run with this template's parameter group: the
 * deployment stops before it touches the cluster.
 */
const versionToDeploy = (pinned, running) => {
    const [pinnedMajor, pinnedMinor] = parse(pinned)
    if (running === undefined) return pinned
    const [runningMajor, runningMinor] = parse(running)
    if (runningMajor > pinnedMajor) {
        throw new Error(`The Aurora cluster runs PostgreSQL ${running}, a later major version than the ${pinnedMajor} this Garnet version deploys. ` +
            `Garnet will not deploy over it: its parameter group is for PostgreSQL ${pinnedMajor}.`)
    }
    return runningMajor === pinnedMajor && runningMinor > pinnedMinor ? running : pinned
}

/** The cluster's engine version, or undefined when there is no such cluster */
const runningVersion = async (clusterIdentifier, context) => {
    try {
        const { DBClusters } = await rds.send(new DescribeDBClustersCommand({ DBClusterIdentifier: clusterIdentifier }), untilCutoff(context))
        if (!DBClusters || DBClusters.length !== 1) throw new Error(`RDS answered with ${DBClusters ? DBClusters.length : 'no'} clusters for ${clusterIdentifier}`)
        return DBClusters[0].EngineVersion
    } catch (error) {
        if (error && error.name === 'DBClusterNotFoundFault') return undefined
        throw error
    }
}

exports.versionToDeploy = versionToDeploy

exports.handler = async (event, context) => {
    console.log(JSON.stringify({ RequestType: event.RequestType, ResourceProperties: event.ResourceProperties }))
    const { ClusterIdentifier, PinnedVersion } = event.ResourceProperties
    const PhysicalResourceId = `${ClusterIdentifier}-engine-version`
    // Nothing to undo: the version only ever goes into the template
    if (event.RequestType === 'Delete') return { PhysicalResourceId: event.PhysicalResourceId || PhysicalResourceId }
    const running = await runningVersion(ClusterIdentifier, context)
    const EngineVersion = versionToDeploy(PinnedVersion, running)
    console.log(running === undefined
        ? `No cluster ${ClusterIdentifier} yet: deploying ${EngineVersion}`
        : `Cluster ${ClusterIdentifier} runs ${running}, Garnet pins ${PinnedVersion}: deploying ${EngineVersion}`)
    return { PhysicalResourceId, Data: { EngineVersion } }
}
