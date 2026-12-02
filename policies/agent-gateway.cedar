// Agent Gateway (inbound AWS_IAM, called by the harness execution role).
//
// Status: ENFORCE since 2026-12-02 (docs/DEPLOY.md, Phase 4). Validated under
// FAIL_ON_ANY_FINDINGS at deploy; the harness role's searches were permitted by this policy
// in LOG_ONLY (DOCS-CHECK 34) and again in ENFORCE (DOCS-CHECK 43).
//
// Format (read by infra/lib/tools-stack.ts): each "// @policy <name>: <description>" line
// starts one AgentCore Policy resource. {{GATEWAY_ARN}} is replaced with this gateway's ARN
// and {{HARNESS_PRINCIPAL_ID}} with the harness role's principal id at synth time; every
// action must be "<target>___<tool>" for a target this stack creates.
//
// Default deny: anything not permitted here (any other tool, MCP listing aside) is refused.

// @policy permit_search_inventory: Only the harness execution role may call search_inventory with a named drug (C1, R4)
permit(
  principal is AgentCore::IamEntity,
  action == AgentCore::Action::"rxgrid-search___search_inventory",
  resource == AgentCore::Gateway::"{{GATEWAY_ARN}}"
) when {
  // Only the RxGrid harness (infra/lib/harness-stack.ts, role rxgrid-harness-execution).
  // {{HARNESS_PRINCIPAL_ID}} = arn:aws:sts::<account>:assumed-role/rxgrid-harness-execution.
  // AWS documents IamEntity.id as the assumed-role ARN WITHOUT a session name; the `like`
  // arm also accepts the form with one, so a docs/runtime mismatch fails neither way.
  // Verified by decision in LOG_ONLY and ENFORCE (DOCS-CHECK 34, 43).
  (principal.id == "{{HARNESS_PRINCIPAL_ID}}" ||
   principal.id like "{{HARNESS_PRINCIPAL_ID}}/*") &&
  // R4: no empty or wildcard queries. The Lambda also requires >= 3 characters
  // (Cedar has no string length operator).
  context.input.drug != "" &&
  context.input.drug != "*"
};
