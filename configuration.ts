import { ARCHITECTURE, DEPLOYMENT_STRATEGY } from "./architecture"

// GARNET PARAMETERS
export const Parameters = {
    /**
     * See regions in which you can deploy Garnet: 
     * https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-vpc-links.html#http-api-vpc-link-availability
    */
    aws_region: "us-east-1",  

    /**
     * Choose between Concentrated (single container) or Distributed (microservices) architecture.
     * You can fine-tune the deployment parameters in architecture.ts
     * - Concentrated: All services in one container, suitable for development and testing
     * - Distributed: 8 specialized microservices, recommended for production deployments
    */
    architecture: ARCHITECTURE.Concentrated,

    /**
     * How the broker services are rolled out.
     * - Rolling (default): tasks are replaced in place. A failing deployment is
     *   detected by the circuit breaker and rolled back automatically.
     * - BlueGreen (Concentrated architecture only): a second task set is started
     *   alongside the current one, the test listener (see deployment_test_listener_port)
     *   moves to it, then production traffic shifts and the old task set is kept for
     *   deployment_bake_time_minutes so rollback is near-instant. Production follows
     *   the test listener within seconds: to test a release there first, add an ECS
     *   lifecycle hook (see DEPLOYMENT.md).
     *
     * IMPORTANT: both task sets share a single Aurora cluster. Use Rolling for any
     * Scorpio release that carries a database schema migration, because rolling back
     * to the previous task set would leave it running against a migrated schema.
     * See DEPLOYMENT.md for the full trade-off.
     */
    deployment_strategy: DEPLOYMENT_STRATEGY.Rolling,

    /**
     * How long the previous task set is retained after traffic shifts, giving you a
     * window to roll back without redeploying. Blue/green only. Both task sets run
     * (and bill) for this duration.
     */
    deployment_bake_time_minutes: 10,

    /**
     * Port on the internal ALB that routes to the new task set before production
     * traffic shifts. Blue/green only, never internet facing.
     */
    deployment_test_listener_port: 8080,

    // API Authorization
    authorization: true,

    /**
     * What `cdk destroy` does with Garnet's data.
     * - false (default): the data is kept. That is the data lake and Athena
     *   results buckets, the Athena workgroup, the Glue database and a final
     *   snapshot of the Aurora cluster. The snapshot is billed until you delete it.
     * - true: destroy deletes all of it, with no snapshot. Use for test and
     *   temporary environments. Deleted data cannot be recovered.
     * It takes effect at deploy time: deploy after changing it, then destroy.
     */
    destroy_data: false
}