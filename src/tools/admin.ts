import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { getCredentials, getUser, listApiKeys, listManagedCustomers, listProviderCustomers, listRoles, listUsers } from '../client.js';
import type { CallToolResult } from './types.js';
import { ADDITIONAL_PARAMS_SCHEMA, PAGING_SCHEMA, errorResult, requireCredentials, textResult } from './shared.js';

export const ADMIN_TOOLS: Tool[] = [
  {
    name: 'umbrella_list_roles',
    description: 'List all administrative roles available in this Umbrella organization.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'umbrella_list_users',
    description: 'List all admin console users for this Umbrella organization.',
    inputSchema: { type: 'object', properties: { ...PAGING_SCHEMA, additionalParams: ADDITIONAL_PARAMS_SCHEMA } },
  },
  {
    name: 'umbrella_get_user',
    description: 'Get a specific Umbrella admin console user by user ID.',
    inputSchema: {
      type: 'object',
      properties: { userId: { type: 'string', description: 'Umbrella user ID.' } },
      required: ['userId'],
    },
  },
  {
    name: 'umbrella_list_api_keys',
    description: 'List all API keys configured for this Umbrella organization.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'umbrella_list_managed_customers',
    description:
      'MSP / Multi-org parent keys only: list the customer (child) organizations of a Managed Provider console (GET /admin/v2/managed/customers). Each customerId is the value to pass as orgId on any other umbrella_* tool to run it against that child organization. Fails on a key that belongs to a single (non-parent) organization. Paged with limit (max 100) and page (1-based).',
    inputSchema: { type: 'object', properties: { limit: PAGING_SCHEMA.limit, page: { type: 'number', description: 'Page number, starting at 1.' } } },
  },
  {
    name: 'umbrella_list_provider_customers',
    description:
      'MSP / Multi-org parent keys only: list the customer (child) organizations of a Provider / Managed Services console (GET /admin/v2/providers/customers). Use this if umbrella_list_managed_customers returns an error or nothing for your console type. Each customerId is the value to pass as orgId on any other umbrella_* tool. Paged with limit (max 100) and page (1-based).',
    inputSchema: { type: 'object', properties: { limit: PAGING_SCHEMA.limit, page: { type: 'number', description: 'Page number, starting at 1.' } } },
  },
];

/** Parent-console tools: they act on the key's own (parent) organization and never take or send orgId. */
export const PARENT_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set(['umbrella_list_managed_customers', 'umbrella_list_provider_customers']);

export async function handleAdminTool(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  const creds = getCredentials();
  const missing = requireCredentials(creds);
  if (missing) return missing;

  try {
    if (name === 'umbrella_list_roles') return textResult(await listRoles(creds!));

    if (name === 'umbrella_list_users') {
      return textResult(
        await listUsers(creds!, {
          limit: args.limit as number | undefined,
          offset: args.offset as number | undefined,
          additionalParams: args.additionalParams as Record<string, string | number | boolean> | undefined,
        })
      );
    }

    if (name === 'umbrella_get_user') {
      const userId = args.userId as string;
      if (!userId) return errorResult('userId is required.');
      return textResult(await getUser(creds!, userId));
    }

    if (name === 'umbrella_list_api_keys') return textResult(await listApiKeys(creds!));

    if (name === 'umbrella_list_managed_customers' || name === 'umbrella_list_provider_customers') {
      const opts = { limit: args.limit as number | undefined, page: args.page as number | undefined };
      return textResult(name === 'umbrella_list_managed_customers' ? await listManagedCustomers(creds!, opts) : await listProviderCustomers(creds!, opts));
    }

    return errorResult(`Unknown admin tool: ${name}`);
  } catch (err) {
    return errorResult((err as Error).message);
  }
}
