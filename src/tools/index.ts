import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { normalizeOrgId, runWithOrgId } from '../client.js';
import { ADMIN_TOOLS, PARENT_ONLY_TOOL_NAMES, handleAdminTool } from './admin.js';
import { errorResult } from './shared.js';
import { DEPLOYMENT_TOOLS, handleDeploymentTool } from './deployments.js';
import { INVESTIGATE_TOOLS, handleInvestigateTool } from './investigate.js';
import { POLICY_TOOLS, handlePolicyTool } from './policies.js';
import { REPORT_TOOLS, handleReportTool } from './reports.js';
import type { CallToolResult } from './types.js';

/** Optional on every tool except the parent-console customer listings (WYREAI-2112). */
const ORG_ID_SCHEMA = {
  type: ['string', 'number'],
  description:
    'Optional. Child organization ID (a customerId from umbrella_list_managed_customers or umbrella_list_provider_customers) to run this call against, for an MSP / Multi-org parent API key. Sent as the X-Umbrella-OrgId header. Omit to use the key\'s own organization.',
} as const;

function withOrgId(tool: Tool): Tool {
  if (PARENT_ONLY_TOOL_NAMES.has(tool.name)) return tool;
  return { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...(tool.inputSchema.properties ?? {}), orgId: ORG_ID_SCHEMA } } };
}

export const ALL_TOOLS: Tool[] = [...DEPLOYMENT_TOOLS, ...ADMIN_TOOLS, ...POLICY_TOOLS, ...REPORT_TOOLS, ...INVESTIGATE_TOOLS].map(withOrgId);

const DEPLOYMENT_NAMES = new Set(DEPLOYMENT_TOOLS.map((t) => t.name));
const ADMIN_NAMES = new Set(ADMIN_TOOLS.map((t) => t.name));
const POLICY_NAMES = new Set(POLICY_TOOLS.map((t) => t.name));
const REPORT_NAMES = new Set(REPORT_TOOLS.map((t) => t.name));
const INVESTIGATE_NAMES = new Set(INVESTIGATE_TOOLS.map((t) => t.name));

export async function dispatchToolCall(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  let orgId: string | undefined;
  if (!PARENT_ONLY_TOOL_NAMES.has(name)) {
    try {
      orgId = normalizeOrgId(args.orgId);
    } catch (err) {
      return errorResult((err as Error).message);
    }
  }
  return runWithOrgId(orgId, () => dispatchInScope(name, args));
}

async function dispatchInScope(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  if (DEPLOYMENT_NAMES.has(name)) return handleDeploymentTool(name, args);
  if (ADMIN_NAMES.has(name)) return handleAdminTool(name, args);
  if (POLICY_NAMES.has(name)) return handlePolicyTool(name, args);
  if (REPORT_NAMES.has(name)) return handleReportTool(name, args);
  if (INVESTIGATE_NAMES.has(name)) return handleInvestigateTool(name, args);
  return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
}
