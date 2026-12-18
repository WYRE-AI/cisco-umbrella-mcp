import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALL_TOOLS, dispatchToolCall } from '../tools/index.js';
import { normalizeOrgId, runWithCredentials, runWithOrgId } from '../client.js';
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

  it.each(['', null, '   ', false, {}, ['123'], -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 'abc', '12 34', '1\r\nX-Evil: 1', '-5', '1.5', '99999999999999999999'].map((bad) => ({ bad })))(
    'rejects invalid orgId $bad before any request is made', async ({ bad }) => {
      const result = await dispatchToolCall('umbrella_list_sites', { orgId: bad });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/orgId must be a numeric/);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it('normalizeOrgId treats only undefined as omission', () => {
    expect(normalizeOrgId(undefined)).toBeUndefined();
    for (const value of [null, '', '   ']) expect(() => normalizeOrgId(value)).toThrow(/orgId/);
    expect(normalizeOrgId(' 42 ')).toBe('42');
    expect(normalizeOrgId(0)).toBe('0');
    expect(normalizeOrgId('123456789012345678')).toBe('123456789012345678');
  });

  it.each(PARENT_ONLY)('%s rejects an explicit orgId before fetching', async (name) => {
    for (const orgId of ['777', null, '']) {
      const result = await dispatchToolCall(name, { orgId });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/always runs on the parent console.*orgId/);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses the scoped orgId unless overridden for one call, and shares the parent token across listings', async () => {
    fetchMock.mockImplementation(async (url: string, init: { headers: Record<string, string> }) =>
      url.endsWith('/auth/v2/token')
        ? jsonResponse({ access_token: init.headers['X-Umbrella-OrgId'] ?? 'parent', expires_in: 3600 })
        : jsonResponse([])
    );

    await runWithCredentials({ apiKey: 'scoped', apiSecret: 'secret', orgId: ' 111 ' }, async () => {
      await dispatchToolCall('umbrella_list_sites', {});
      await dispatchToolCall('umbrella_list_sites', { orgId: '222' });
      for (const name of PARENT_ONLY) await dispatchToolCall(name, {});
      await dispatchToolCall('umbrella_list_sites', {});
    });

    expect(fetchMock.mock.calls.map(call => headerOf(call, 'X-Umbrella-OrgId'))).toEqual([
      '111', '111', '222', '222', undefined, undefined, undefined, '111',
    ]);
    const apiCalls = fetchMock.mock.calls.filter(([url]) => !url.endsWith('/auth/v2/token'));
    expect(apiCalls.map(call => headerOf(call, 'Authorization'))).toEqual([
      'Bearer 111', 'Bearer 222', 'Bearer parent', 'Bearer parent', 'Bearer 111',
    ]);
  });

  it.each(['', '   ', 'invalid', null])('rejects invalid scoped orgId %j without parent fallback', async (orgId) => {
    const result = await runWithCredentials({ apiKey: 'key', apiSecret: 'secret', orgId: orgId as string }, () =>
      dispatchToolCall('umbrella_list_sites', {})
    );
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/orgId must be a numeric/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('retains the enclosing organization across async dispatch when orgId is omitted', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ access_token: 'tok', expires_in: 3600 })).mockResolvedValueOnce(jsonResponse([]));

    const result = await runWithOrgId('123', async () => {
      await Promise.resolve();
      return dispatchToolCall('umbrella_list_sites', {});
    });

    expect(JSON.parse(textOf(result))).toEqual([]);
    expect(fetchMock.mock.calls.map(call => headerOf(call, 'X-Umbrella-OrgId'))).toEqual(['123', '123']);
  });

  it.each([
    { source: 'scoped orgId', creds: { apiKey: 'key', apiSecret: '', orgId: '123' }, args: {} },
    { source: 'dispatcher orgId', creds: { apiKey: 'key', apiSecret: '' }, args: { orgId: '123' } },
    { source: 'no orgId', creds: { apiKey: 'key', apiSecret: '' }, args: {} },
    { source: 'no API key', creds: { apiKey: '', apiSecret: 'secret' }, args: {} },
  ])('rejects incomplete scoped credentials despite environment credentials ($source)', async ({ creds, args }) => {
    const result = await runWithCredentials(creds, () => dispatchToolCall('umbrella_list_sites', args));
    expect(result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('isolates tokens and headers across concurrent tenants and later parent calls', async () => {
    fetchMock.mockImplementation(async (url: string, init: { headers: Record<string, string> }) => {
      const org = init.headers['X-Umbrella-OrgId'] ?? null;
      const auth = init.headers.Authorization;
      if (url.endsWith('/auth/v2/token')) {
        const pair = Buffer.from(auth.slice('Basic '.length), 'base64').toString();
        return jsonResponse({ access_token: `${pair}/${org ?? 'parent'}`, expires_in: 3600 });
      }
      return jsonResponse([{ org, auth }]);
    });

    const call = (tenant: string, orgId?: string) =>
      runWithCredentials({ apiKey: tenant, apiSecret: `secret-${tenant}` }, async () => {
        await Promise.resolve();
        const result = await dispatchToolCall('umbrella_list_sites', orgId ? { orgId } : {});
        expect(JSON.parse(textOf(result))).toEqual([{
          org: orgId ?? null, auth: `Bearer ${tenant}:secret-${tenant}/${orgId ?? 'parent'}`,
        }]);
      });

    await Promise.all([call('a', '111'), call('b', '222'), call('a')]);
    await Promise.all([call('a'), call('b'), call('b', '111'), call('a', '222')]);
  });

  function mockTokenCache() {
    const exchanges: string[] = [];
    fetchMock.mockImplementation(async (url: string, init: { headers: Record<string, string> }) => {
      const org = init.headers['X-Umbrella-OrgId'];
      if (url.endsWith('/auth/v2/token')) {
        const pair = Buffer.from(init.headers.Authorization.slice('Basic '.length), 'base64').toString();
        const token = `${pair}/${org ?? 'parent'}`;
        exchanges.push(token);
        return jsonResponse({ access_token: token, expires_in: 3600 });
      }
      return jsonResponse([init.headers.Authorization, org]);
    });
    const call = async (apiKey: string, orgId?: number, apiSecret = 'secret') => {
      const result = await runWithCredentials({ apiKey, apiSecret }, () =>
        dispatchToolCall('umbrella_list_sites', { orgId })
      );
      expect(JSON.parse(textOf(result))).toEqual([
        `Bearer ${apiKey}:${apiSecret}/${orgId ?? 'parent'}`, orgId === undefined ? null : String(orgId),
      ]);
    };
    return { exchanges, call };
  }

  it('evicts only the least recently used org of the pair at its limit', async () => {
    const { exchanges, call } = mockTokenCache();
    // Same key, different secrets must have independent shares.
    await call('key', undefined, 'b');
    await call('key', 2, 'b');
    for (let id = 1; id <= 25; id++) await call('key', id, 'a');
    expect(exchanges).toHaveLength(27);

    await call('key', 1, 'a'); // Move org 1 behind org 2 in recency order.
    await call('key', 26, 'a');
    await call('key', 1, 'a');
    await call('key', 2, 'a'); // Re-exchange for the evicted org.
    await call('key', 2, 'a');
    await call('key', undefined, 'b');
    await call('key', 2, 'b');
    expect(exchanges.slice(27)).toEqual(['key:a/26', 'key:a/2']);
  });

  it('keeps a refreshed org and evicts the next oldest org at the pair limit', async () => {
    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    const { exchanges, call } = mockTokenCache();
    try {
      await call('refresh', 1);
      now.mockReturnValue(start + 60_000);
      for (let id = 2; id <= 25; id++) await call('refresh', id);
      expect(exchanges).toHaveLength(25);

      // Org 1 has 30 seconds left. All others are outside the 60-second refresh skew.
      now.mockReturnValue(start + 3600_000 - 30_000);
      await call('refresh', 1);
      await call('refresh', 26);
      await call('refresh', 1);
      await call('refresh', 2);
      expect(exchanges.slice(25)).toEqual(['refresh:secret/1', 'refresh:secret/26', 'refresh:secret/2']);
    } finally {
      now.mockRestore();
    }
  });

  it('serves new pairs uncached at 500 live entries until expiry frees space', async () => {
    // Start after tokens from earlier tests in the shared cache have expired.
    const start = Date.now() + 2 * 3600_000;
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    const { exchanges, call } = mockTokenCache();
    try {
      for (let i = 0; i < 20; i++) {
        for (let id = 1; id <= 25; id++) await call(`pair-${i}`, id);
      }
      await call('new');
      await call('new');
      await call('pair-0', 1);
      await call('pair-19', 25);
      expect(exchanges.slice(500)).toEqual(['new:secret/parent', 'new:secret/parent']);

      now.mockReturnValue(start + 3600_000);
      await call('new');
      await call('new');
      expect(exchanges.slice(502)).toEqual(['new:secret/parent']);
    } finally {
      now.mockRestore();
    }
  });

  it('umbrella_list_managed_customers calls GET /admin/v2/managed/customers with paging and never sends orgId', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: 'tok', expires_in: 3600 }))
      .mockResolvedValueOnce(jsonResponse([{ customerId: 12929, seats: 1000 }]));

    const result = await dispatchToolCall('umbrella_list_managed_customers', { limit: 50, page: 2 });

    expect(JSON.parse(textOf(result))).toEqual([{ customerId: 12929, seats: 1000 }]);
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
