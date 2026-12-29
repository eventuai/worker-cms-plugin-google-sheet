import { afterEach, expect, it, vi } from 'vitest';
import worker from './signed-worker';
import { pageHash, pageSignature } from '../src/integrity';
import type { CmsPage, PluginEnv } from '../src/types';

const plugin = worker as { fetch(request: Request, env: PluginEnv): Promise<Response> };
const env = (types?: string): PluginEnv => ({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 's', SYNC_PAGE_TYPES: types, DEFAULT_LANGUAGE: 'en', GOOGLE_ACCESS_TOKEN: 'test-token' });
const guest: CmsPage = {
  id: 11, page_type: 'guest', name: 'Ada Lee', slug: 'ada-lee', weight: 0, start: null, end: null, timezone: null, page_id: null, updated_at: '',
  lect: { email: 'ada@example.test', status: 'pending' },
};
const hidden: CmsPage = { ...guest, name: '***', slug: '***', lect: { email: '***', status: 'pending' } };
const event: CmsPage = { ...guest, id: 12, page_type: 'event', name: 'Gala', slug: 'gala', lect: { status: 'open' } };

afterEach(() => vi.unstubAllGlobals());

/** Runs `action`; returns what reached Google and what the CMS was asked to save. */
async function run(action: string, guestPage: CmsPage, types = 'event,guest') {
  const signature = pageSignature(await pageHash('s', 'sheet-1', guest));
  const wrote: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? 'GET';
    if (method !== 'GET') wrote.push(`${method} ${url.hostname}${url.pathname} ${String(init?.body ?? '')}`);
    if (url.hostname === 'sheets.googleapis.com') {
      return Response.json(url.pathname.includes('/values/')
        ? { values: [['id', 'name', 'slug', '@email', '@status', '_signature'], ['11', 'Ada Lee', 'ada-lee', 'ada@example.test', 'confirmed', signature]] }
        : { sheets: [] });
    }
    if (/\/pages\/11$/.test(url.pathname)) return Response.json({ page: guestPage });
    const pages = url.searchParams.get('page_type') === 'event' ? [event] : [guestPage];
    return Response.json({ pages, total: 1 });
  });
  const response = await plugin.fetch(new Request('https://plugin.test/__plugin/admin/sync', {
    method: 'POST',
    headers: { 'x-plugin-secret': 's', 'x-cms-user': JSON.stringify({ id: 'u1', role: 'admin', pii_reveal: true, acting_token: 'signed' }) },
    body: new URLSearchParams({ action, spreadsheet_id: 'sheet-1', page_types: types, language: 'en' }),
  }), env('event,guest'));
  return { status: response.status, text: await response.text(), wrote };
}

it('asks to see real details of exactly the types it syncs', async () => {
  const manifest = async (types?: string) =>
    (await (await plugin.fetch(new Request('https://plugin.test/__plugin/manifest'), env(types))).json() as { capabilities: string[] }).capabilities;
  expect(await manifest()).toEqual(['reveal:*']);
  expect(await manifest('event, guest')).toEqual(['reveal:event', 'reveal:guest']);
});

it('leaves the whole spreadsheet alone when any page is hidden', async () => {
  for (const action of ['preview', 'export']) {
    const { status, text, wrote } = await run(action, hidden);
    expect(status, action).toBe(409);
    expect(text).toContain('for guest under Plugins');
    expect(wrote).toEqual([]);
  }
  const { status, wrote } = await run('export', guest);
  expect(status).toBe(200);
  expect(wrote.join()).toContain('ada@example.test');
});

it('says a page is hidden, not that it changed, when a row is imported', async () => {
  const { text, wrote } = await run('import', hidden, 'guest');
  expect(text).toContain('Row 2: The CMS hides names and contact details');
  expect(wrote.filter((entry) => entry.includes('cms.test'))).toEqual([]);
  expect((await run('import', guest, 'guest')).wrote.filter((entry) => entry.includes('cms.test'))).toHaveLength(1);
});
