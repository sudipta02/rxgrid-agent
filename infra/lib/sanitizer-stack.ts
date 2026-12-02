import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Stack, StackProps, RemovalPolicy, CfnOutput, Duration } from "aws-cdk-lib";
import * as apigw from "aws-cdk-lib/aws-apigateway";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { NodejsFunction, OutputFormat } from "aws-cdk-lib/aws-lambda-nodejs";
import { Construct } from "constructs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, "../..");

export interface SanitizerStackProps extends StackProps {
  sessions: dynamodb.ITableV2;
  userPool: cognito.IUserPool;
  userClients: cognito.IUserPoolClient[];
  /** User Gateway MCP endpoint (ToolsStack). */
  userGatewayUrl: string;
  /** Harness ARN (HarnessStack): the only harness this API invokes. */
  harnessArn: string;
  /** User Gateway tool names, "<target>___<tool>". */
  createHoldTool: string;
  listHoldsTool: string;
  /**
   * Guardrail applied to the agent's streamed text with source OUTPUT (layer 9): `rxgrid-input`
   * from HooksStack, whose dosing topic and content filters also have output settings.
   */
  outputGuardrail: { id: string; arn: string; versionParameterName: string; configHash: string };
}

/**
 * RxGrid sanitizer API (layer L2): the only way a browser reaches the harness.
 *
 *   Regional REST API -> Cognito authorizer (access tokens) -> streaming Lambda
 *     POST /sessions, POST /chat, POST /confirm  (NDJSON responses)
 *
 * REST (not HTTP API) because agent turns can outlast the HTTP API's 30 s limit; REST
 * response streaming allows up to 15 min (5 min idle on Regional endpoints). BUT the
 * integration timeout still caps the WHOLE streamed response (default 29 s, seen live on
 * 2026-12-01, docs/BREAKS.md). Raising it needs the account quota L-E5AE38E3 ("Maximum
 * integration timeout in milliseconds") above the value set here, or the deploy fails.
 * Override with -c sanitizerIntegrationTimeoutSeconds=<n> (e.g. 29 before the quota is raised).
 *
 * The Lambda calls the harness and the User Gateway with the person's own bearer token,
 * so its role needs nothing but the Sessions table. The harness ARN comes from HarnessStack.
 * Context:
 *   -c allowedOrigins=https://app.example.com,http://localhost:3000   (CORS)
 */
export class SanitizerStack extends Stack {
  readonly api: apigw.RestApi;

  constructor(scope: Construct, id: string, props: SanitizerStackProps) {
    super(scope, id, props);
    const { sessions, userPool, userClients } = props;

    const { harnessArn } = props;
    const allowedOrigins: string[] = String(this.node.tryGetContext("allowedOrigins") ?? "http://localhost:3000")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    // ------------------------------------------------------------------ Lambda
    const logGroup = new logs.LogGroup(this, "SanitizerLogs", {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const role = new iam.Role(this, "SanitizerRole", {
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      description: "RxGrid sanitizer API: own logs, the Sessions table, and ApplyGuardrail on the output guardrail",
    });
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: "WriteOwnLogs",
        actions: ["logs:CreateLogStream", "logs:PutLogEvents"],
        resources: [logGroup.logGroupArn],
      }),
    );
    // No Scan, no Delete: sessions are revoked with UpdateItem and expire by TTL.
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: "Sessions",
        actions: ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem"],
        resources: [sessions.tableArn],
      }),
    );

    // Layer 9: one guardrail only. ApplyGuardrail is the only Bedrock action (no model invocation).
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: "ApplyOutputGuardrail",
        actions: ["bedrock:ApplyGuardrail"],
        resources: [props.outputGuardrail.arn],
      }),
    );

    const fn = new NodejsFunction(this, "SanitizerFn", {
      role,
      entry: path.join(repoRoot, "lambdas/sanitizer/index.ts"),
      projectRoot: repoRoot,
      depsLockFilePath: path.join(repoRoot, "package-lock.json"),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 512,
      // Under the 5-minute idle limit of a Regional streaming API; a turn is capped at 4 rounds.
      timeout: Duration.minutes(4),
      // Cost and abuse cap on model turns for the Function URL, which has no API Gateway
      // throttle: at most this many requests run at once; more get 429 (account limit is 400).
      reservedConcurrentExecutions: 5,
      logGroup,
      environment: {
        SESSIONS_TABLE: sessions.tableName,
        USER_POOL_ID: userPool.userPoolId,
        CLIENT_IDS: userClients.map((c) => c.userPoolClientId).join(","),
        HARNESS_ARN: harnessArn,
        USER_GATEWAY_URL: props.userGatewayUrl,
        CREATE_HOLD_TOOL: props.createHoldTool,
        LIST_HOLDS_TOOL: props.listHoldsTool,
        OUTPUT_GUARDRAIL_ID: props.outputGuardrail.id,
        // Resolved from SSM at deploy time; the hash makes every guardrail change redeploy this.
        OUTPUT_GUARDRAIL_VERSION: ssm.StringParameter.valueForStringParameter(this, props.outputGuardrail.versionParameterName),
        OUTPUT_GUARDRAIL_CONFIG: props.outputGuardrail.configHash,
        ALLOWED_ORIGINS: allowedOrigins.join(","),
      },
      bundling: { format: OutputFormat.ESM, minify: true, sourceMap: false, target: "node22" },
    });

    // ------------------------------------------------------------------ API
    this.api = new apigw.RestApi(this, "SanitizerApi", {
      restApiName: "rxgrid-sanitizer",
      description: "RxGrid sanitizer API: the only path from the browser to the harness",
      endpointConfiguration: { types: [apigw.EndpointType.REGIONAL] },
      deployOptions: {
        stageName: "v1",
        // Cost and abuse control: every /chat call runs the model.
        throttlingRateLimit: 5,
        throttlingBurstLimit: 10,
      },
      defaultCorsPreflightOptions: {
        allowOrigins: allowedOrigins,
        allowMethods: ["POST", "OPTIONS"],
        allowHeaders: ["Authorization", "Content-Type"],
        maxAge: Duration.hours(1),
      },
      cloudWatchRole: false, // no account-level API Gateway logging role
    });

    const authorizer = new apigw.CognitoUserPoolsAuthorizer(this, "CognitoAuthorizer", {
      authorizerName: "rxgrid-cognito-access-token",
      cognitoUserPools: [userPool],
    });
    // With authorizationScopes set, API Gateway validates ACCESS tokens (which carry the
    // pharmacy_id/role claims), not ID tokens. Cognito user-pool sign-in grants this scope.
    const methodOptions: apigw.MethodOptions = {
      authorizer,
      authorizationType: apigw.AuthorizationType.COGNITO,
      authorizationScopes: ["aws.cognito.signin.user.admin"],
    };
    // Above the Lambda's 4-minute timeout, so the Lambda (not API Gateway) ends a runaway turn.
    const timeoutSeconds = Number(this.node.tryGetContext("sanitizerIntegrationTimeoutSeconds") ?? 260);
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 900) {
      throw new Error("sanitizerIntegrationTimeoutSeconds must be an integer from 1 to 900.");
    }
    const integration = new apigw.LambdaIntegration(fn, {
      responseTransferMode: apigw.ResponseTransferMode.STREAM,
      timeout: Duration.seconds(timeoutSeconds),
    });
    for (const route of ["sessions", "chat", "confirm"]) {
      this.api.root.addResource(route).addMethod("POST", integration, methodOptions);
    }

    // ------------------------------------------------------------ Function URL
    // The browser's front door since 2026-12-02: REST streaming is cut at the 29 s integration
    // timeout until the account quota L-E5AE38E3 is raised (docs/BREAKS.md). A Function URL
    // streams for up to 15 minutes. Auth type NONE means Lambda does not check AWS
    // credentials; every route still verifies the person's Cognito access token in the handler
    // before anything else (lambdas/sanitizer/index.ts), the same check as the REST authorizer.
    const url = fn.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.NONE,
      invokeMode: lambda.InvokeMode.RESPONSE_STREAM,
      cors: {
        allowedOrigins,
        allowedMethods: [lambda.HttpMethod.POST],
        allowedHeaders: ["authorization", "content-type"],
        maxAge: Duration.hours(1),
      },
    });

    new CfnOutput(this, "SanitizerApiUrl", { value: this.api.url });
    new CfnOutput(this, "SanitizerFunctionUrl", { value: url.url });
    new CfnOutput(this, "SanitizerHarnessArn", { value: harnessArn });
  }
}
