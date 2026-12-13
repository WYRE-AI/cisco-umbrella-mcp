import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALL_TOOLS, dispatchToolCall } from '../tools/index.js';
import { normalizeOrgId } from '../client.js';
import { textOf } from './test-helpers.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const ENV_KEYS = ['CISCOUMBRELLA_API_KEY', 'CISCOUMBRELLA_API_SECRET'] as const;
const PARENT_ONLY = ['umbrella_list_managed_customers', 'umbrella_list_provider_customers'];

describe('MSP child organization support (WYREAI-2112)', () => {
  const fetchMock = vi.fn();
  let credCounter = 0;

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    credCounter += 1;
    // Fresh key per test: the token cache is keyed by credentials and is module-global.
    process.env.CISCOUMBRELLA_API_KEY = `ORG-KEY-${credCounter}`;
    process.env.CISCOUMBRELLA_API_SECRET = 'SECRET1';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const key of ENV_KEYS) delete process.env[key];
  });

  const headerOf = (call: unknown[], name: string): string | undefined => {
    const init = call[1] as { headers: Record<string, string> };
    return init.headers[name];
  };

  it('without orgId sends no X-Umbrella-OrgId on the token request or the API request (existing single-org behavior)', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ access_token: 'tok', expires_in: 3600 })).mockResolvedValueOnce(jsonResponse([]));

    await dispatchToolCall('umbrella_list_sites', {});

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(headerOf(fetchMock.mock.calls[0], 'X-Umbrella-OrgId')).toBeUndefined();
    expect(headerOf(fetchMock.mock.calls[1], 'X-Umbrella-OrgId')).toBeUndefined();
    expect(headerOf(fetchMock.mock.calls[1], 'Authorization')).toBe('Bearer tok');
  });

  it('with orgId sends X-Umbrella-OrgId on both the token request and the API request', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ access_token: 'child-tok', expires_in: 3600 })).mockResolvedValueOnce(jsonResponse([{ id: 1 }]));

    const result = await dispatchToolCall('umbrella_list_sites', { orgId: '12929' });

    expect(JSON.parse(textOf(result))).toEqual([{ id: 1 }]);
    expect(new URL(fetchMock.mock.calls[0][0] as string).pathname).toBe('/auth/v2/token');
    expect(headerOf(fetchMock.mock.calls[0], 'X-Umbrella-OrgId')).toBe('12929');
    expect(new URL(fetchMock.mock.calls[1][0] as string).pathname).toBe('/deployments/v2/sites');
    expect(headerOf(fetchMock.mock.calls[1], 'X-Umbrella-OrgId')).toBe('12929');
    expect(headerOf(fetchMock.mock.calls[1], 'Authorization')).toBe('Bearer child-tok');
  });

  it('accepts a numeric orgId', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ access_token: 'tok', expires_in: 3600 })).mockResolvedValueOnce(jsonResponse([]));

    await dispatchToolCall('umbrella_list_roles', { orgId: 12929 });

    expect(headerOf(fetchMock.mock.calls[1], 'X-Umbrella-OrgId')).toBe('12929');
  });

  it('keeps parent and child tokens apart: same key, different orgId, separate token exchanges, and each is cached', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: 'parent-tok', expires_in: 3600 }))
      .mockResolvedValueOnce(jsonResponse([]))
      .mockResolvedValueOnce(jsonResponse({ access_token: 'child-tok', expires_in: 3600 }))
      .mockResolvedValueOnce(jsonResponse([]))
      .mockResolvedValueOnce(jsonResponse([]))
      .mockResolvedValueOnce(jsonResponse([]));

    await dispatchToolCall('umbrella_list_sites', {});
    await dispatchToolCall('umbrella_list_sites', { orgId: '555' });
    await dispatchToolCall('umbrella_list_sites', {}); // parent token reused
    await dispatchToolCall('umbrella_list_sites', { orgId: '555' }); // child token reused

    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(headerOf(fetchMock.mock.calls[1], 'Authorization')).toBe('Bearer parent-tok');
    expect(headerOf(fetchMock.mock.calls[3], 'Authorization')).toBe('Bearer child-tok');
    expect(headerOf(fetchMock.mock.calls[4], 'Authorization')).toBe('Bearer parent-tok');
    expect(headerOf(fetchMock.mock.calls[5], 'Authorization')).toBe('Bearer child-tok');
  });

  it('does not leak orgId between concurrent calls', async () => {
    fetchMock.mockImplementation(async (url: string, init: { headers: Record<string, string> }) => {
      const path = new URL(url).pathname;
      if (path === '/auth/v2/token') return jsonResponse({ access_token: `tok-${init.headers['X-Umbrella-OrgId'] ?? 'parent'}`, expires_in: 3600 });
      return jsonResponse([{ sawOrg: init.headers['X-Umbrella-OrgId'] ?? null }]);
    });

    const [a, b, c] = await Promise.all([
      dispatchToolCall('umbrella_list_sites', { orgId: '111' }),
      dispatchToolCall('umbrella_list_sites', { orgId: '222' }),
      dispatchToolCall('umbrella_list_sites', {}),
    ]);

    expect(JSON.parse(textOf(a))).toEqual([{ sawOrg: '111' }]);
    expect(JSON.parse(textOf(b))).toEqual([{ sawOrg: '222' }]);
    expect(JSON.parse(textOf(c))).toEqual([{ sawOrg: null }]);
  });

  it.each(['abc', '12 34', '1\r\nX-Evil: 1', '-5', '1.5', '99999999999999999999'])('rejects a non-numeric orgId (%j) before any request is made', async (bad) => {
    const result = await dispatchToolCall('umbrella_list_sites', { orgId: bad });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/orgId must be a numeric/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('normalizeOrgId treats undefined, null and empty string as no child org', () => {
    expect(normalizeOrgId(undefined)).toBeUndefined();
    expect(normalizeOrgId(null)).toBeUndefined();
    expect(normalizeOrgId('')).toBeUndefined();
    expect(normalizeOrgId(' 42 ')).toBe('42');
  });

  it('umbrella_list_managed_customers calls GET /admin/v2/managed/customers with paging and never sends orgId', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: 'tok', expires_in: 3600 }))
      .mockResolvedValueOnce(jsonResponse([{ customerId: 12929, customerName: 'cisco', seats: 1000 }]));

    const result = await dispatchToolCall('umbrella_list_managed_customers', { limit: 50, page: 2, orgId: '777' });

    expect(JSON.parse(textOf(result))).toEqual([{ customerId: 12929, customerName: 'cisco', seats: 1000 }]);
    const parsed = new URL(fetchMock.mock.calls[1][0] as string);
    expect(parsed.pathname).toBe('/admin/v2/managed/customers');
    expect(parsed.searchParams.get('limit')).toBe('50');
    expect(parsed.searchParams.get('page')).toBe('2');
    expect(headerOf(fetchMock.mock.calls[0], 'X-Umbrella-OrgId')).toBeUndefined();
    expect(headerOf(fetchMock.mock.calls[1], 'X-Umbrella-OrgId')).toBeUndefined();
  });

  it('umbrella_list_provider_customers calls GET /admin/v2/providers/customers', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ access_token: 'tok', expires_in: 3600 })).mockResolvedValueOnce(jsonResponse([]));

    await dispatchToolCall('umbrella_list_provider_customers', {});

    expect(new URL(fetchMock.mock.calls[1][0] as string).pathname).toBe('/admin/v2/providers/customers');
  });

  it('surfaces a vendor 403 from the customer listing as a tool error (key is not a parent key)', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: 'tok', expires_in: 3600 }))
      .mockResolvedValueOnce(jsonResponse({ message: 'Forbidden' }, 403))
      .mockResolvedValueOnce(jsonResponse({ access_token: 'tok2', expires_in: 3600 }))
      .mockResolvedValueOnce(jsonResponse({ message: 'Forbidden' }, 403));

    const result = await dispatchToolCall('umbrella_list_managed_customers', {});

    expect(result.isError).toBe(true);
  });

  it('advertises an optional orgId on every tool except the two parent-console listings, and never requires it', () => {
    for (const tool of ALL_TOOLS) {
      const props = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
      if (PARENT_ONLY.includes(tool.name)) {
        expect(props.orgId, tool.name).toBeUndefined();
      } else {
        expect(props.orgId, tool.name).toBeDefined();
      }
      expect(tool.inputSchema.required ?? [], tool.name).not.toContain('orgId');
    }
    expect(ALL_TOOLS.map((t) => t.name)).toEqual(expect.arrayContaining(PARENT_ONLY));
  });
});
