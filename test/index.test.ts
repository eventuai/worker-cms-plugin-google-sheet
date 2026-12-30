import { actingToken, CmsClient } from '../src/cms';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from './signed-worker';
import { callbackToken, pageHash, pageSignature } from '../src/integrity';
import { filterAndSortPages } from '../src/search';
import { flattenLect, pagesToSheetValues, sheetValuesToUpdates } from '../src/sheet-mapper';
import type { CmsPage, PluginEnv } from '../src/types';

const plugin = worker as { fetch(request: Request, env: PluginEnv): Promise<Response> };

const SERVICE_TOKEN = 'a'.repeat(43);
const PROTOCOL = { version: 1, modules: [], security: { version: 1, capabilities: ['scoped-service-identity'] } };

function env(overrides: Partial<PluginEnv> = {}): PluginEnv {
  return {
    CMS_URL: 'https://cms.test',
    PLUGIN_SECRET: 'shared-secret',
    SYNC_PAGE_TYPES: 'guest,contact',
    DEFAULT_LANGUAGE: 'en',
    GOOGLE_ACCESS_TOKEN: 'test-token',
    SHEET_WEBHOOK_SECRET: 'sheet-secret',
    SERVICE_TOKEN_IMPORT: SERVICE_TOKEN,
    ...overrides,
  };
}

function request(path: string, init: RequestInit = {}, role = 'admin'): Request {
  const headers = new Headers(init.headers);
  if (!headers.has('x-plugin-secret')) headers.set('x-plugin-secret', 'shared-secret');
  if (!headers.has('x-cms-user')) headers.set('x-cms-user', JSON.stringify({ id: 'u1', role, pii_reveal: true }));
  return new Request(`https://plugin.test${path}`, { ...init, headers });
}

// Matches the page state the import-path mocks return from GET /pages/:id.
const guestPage: CmsPage = {
  id: 11,
  page_type: 'guest',
  name: 'Ada Guest',
  slug: 'ada-guest',
  weight: 9,
  start: null,
  end: null,
  timezone: null,
  page_id: null,
  updated_at: '2026-07-06',
  lect: { status: 'pending', name: { mis: 'Ada default' } },
};

function guestRowHash(spreadsheetId = 'sheet-123'): Promise<string> {
  return pageHash('shared-secret', spreadsheetId, guestPage);
}

async function guestRowSignature(spreadsheetId = 'sheet-123'): Promise<string> {
  return pageSignature(await guestRowHash(spreadsheetId));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('manifest', () => {
  it('declares configured delegated page types', async () => {
    const response = await plugin.fetch(request('/__plugin/manifest'), env({ SYNC_PAGE_TYPES: 'event, guest' }));
    const manifest = await response.json() as { contentTypes: { readTypes: string[]; writeTypes: string[] } };
    expect(manifest.contentTypes.readTypes).toEqual(['event', 'guest']);
    expect(manifest.contentTypes.writeTypes).toEqual(['event', 'guest']);
  });

  it('defaults to the "*" wildcard declaration when SYNC_PAGE_TYPES is unset', async () => {
    const response = await plugin.fetch(request('/__plugin/manifest'), env({ SYNC_PAGE_TYPES: undefined }));
    const manifest = await response.json() as { contentTypes: { readTypes: string[]; writeTypes: string[] } };
    expect(manifest.contentTypes.readTypes).toEqual(['*']);
    expect(manifest.contentTypes.writeTypes).toEqual(['*']);
  });
});

describe('sheet mapper', () => {
  it('uses CMS edit-form names for attributes, pointers, localized fields and items', () => {
    const flat = flattenLect({
      _pointers: { mail_list: '44' },
      status: 'confirmed',
      name: { mis: 'Ada default', en: 'Ada', 'zh-hant': '愛達' },
      response: [{ status: 'yes', message: { mis: 'Default message', en: 'See you' } }],
      _blocks: [{
        _type: 'button',
        _weight: 0,
        title: 'Hero CTA',
        label: { mis: 'Default RSVP', en: 'RSVP now' },
        action: [{ label: { mis: 'Open' }, url: 'https://example.com' }],
      }],
    }, 'en');

    expect(flat).toMatchObject({
      '*mail_list': '44',
      '@status': 'confirmed',
      '.name|mis': 'Ada default',
      '.name|en': 'Ada',
      '.name|zh-hant': '愛達',
      '.response[0]@status': 'yes',
      '.response[0].message|mis': 'Default message',
      '.response[0].message|en': 'See you',
      '@_blocks[0]@_type': 'button',
      '@_blocks[0]@_weight': '0',
      '@_blocks[0]@title': 'Hero CTA',
      '@_blocks[0].label|mis': 'Default RSVP',
      '@_blocks[0].label|en': 'RSVP now',
      '@_blocks[0].action[0].label|mis': 'Open',
      '@_blocks[0].action[0]@url': 'https://example.com',
    });
    expect(flat).not.toHaveProperty('@_blocks_json');
  });

  it('builds CMS updates from edited sheet rows', () => {
    const [update] = sheetValuesToUpdates([
      [
        'id',
        'page_type',
        'name',
        'slug',
        'weight',
        '*mail_list',
        '@status',
        '.name|mis',
        '.name|en',
        '.response[0]@status',
        '@_blocks[0]@_type',
        '@_blocks[0]@_weight',
        '@_blocks[0]@title',
        '@_blocks[0].label|mis',
        '@_blocks[0].action[0].label|mis',
        '@_blocks[0].action[0]@url',
      ],
      [
        '11',
        'guest',
        'Ada Lovelace',
        'ada',
        '7',
        '44',
        'confirmed',
        'Ada default',
        'Ada',
        'yes',
        'button',
        '0',
        'Hero CTA',
        'Default RSVP',
        'Open',
        'https://example.com',
      ],
    ], 'guest', 'en');

    expect(update.id).toBe(11);
    expect(update.input).toMatchObject({ page_type: 'guest', name: 'Ada Lovelace', slug: 'ada', weight: 7 });
    expect(update.input.lect).toEqual({
      _pointers: { mail_list: '44' },
      status: 'confirmed',
      name: { mis: 'Ada default', en: 'Ada' },
      response: [{ status: 'yes' }],
      _blocks: [{
        _type: 'button',
        _weight: '0',
        title: 'Hero CTA',
        label: { mis: 'Default RSVP' },
        action: [{ label: { mis: 'Open' }, url: 'https://example.com' }],
      }],
    });
  });

  it('ignores the page_type cell so a row cannot retype a page', () => {
    const [update] = sheetValuesToUpdates([
      ['id', 'page_type', 'name'],
      ['11', 'event', 'Ada Guest'],
    ], 'guest', 'en');

    expect(update.input.page_type).toBe('guest');
  });

  it('leaves blocks alone when the _blocks_json cell is blank or broken', () => {
    const lect = (cell: string) => sheetValuesToUpdates([['id', '@_blocks_json'], ['12', cell]], 'guest', 'en')[0].input.lect;
    expect(lect('')).toEqual({});
    expect(lect('[{')).toEqual({});
    expect(lect('[]')).toEqual({ _blocks: [] });
  });

  it('captures the _signature cell without treating it as lect content', () => {
    const [update] = sheetValuesToUpdates([
      ['id', 'name', '@status', '_signature'],
      ['11', 'Ada Guest', 'confirmed', 'token-abc'],
    ], 'guest', 'en');

    expect(update.signature).toBe('token-abc');
    expect(update.input.lect).toEqual({ status: 'confirmed' });
  });

  it('keeps each update anchored to its real sheet row across blank rows', () => {
    const updates = sheetValuesToUpdates([
      ['id', 'name', '_signature'],
      ['11', 'Row two', 'a'],
      ['', '', ''],
      ['13', 'Row four', 'c'],
    ], 'guest', 'en');

    expect(updates.map((update) => update.rowNumber)).toEqual([2, 4]);
  });

  it('limits exported sheet values to selected columns while keeping id', () => {
    const values = pagesToSheetValues([{
      id: 11,
      page_type: 'guest',
      name: 'Ada Guest',
      slug: 'ada',
      weight: 2,
      start: null,
      end: null,
      timezone: null,
      page_id: null,
      updated_at: '2026-07-06',
      lect: { status: 'confirmed', name: { en: 'Ada' } },
    }], 'en', ['name', '@status']);

    expect(values).toEqual([
      ['id', 'name', '@status'],
      ['11', 'Ada Guest', 'confirmed'],
    ]);
  });

  it('omits page_type from generated export columns because the sheet tab is the type', () => {
    const values = pagesToSheetValues([guestPage], 'mis');

    expect(values[0]).toContain('id');
    expect(values[0]).toContain('name');
    expect(values[0]).not.toContain('page_type');
  });
});

describe('integrity tokens', () => {
  it('is stable across key order but changes with content and spreadsheet', async () => {
    const reordered = { ...guestPage, lect: { name: { mis: 'Ada default' }, status: 'pending' } };
    expect(await pageHash('shared-secret', 'sheet-123', reordered)).toBe(await guestRowHash());

    const edited = { ...guestPage, lect: { ...guestPage.lect, status: 'confirmed' } };
    expect(await pageHash('shared-secret', 'sheet-123', edited)).not.toBe(await guestRowHash());
    expect(await pageHash('shared-secret', 'other-sheet', guestPage)).not.toBe(await guestRowHash());
    expect(await pageHash('other-key', 'sheet-123', guestPage)).not.toBe(await guestRowHash());
  });
});

describe('criteria filtering', () => {
  const pages = [
    {
      id: 11,
      page_type: 'guest',
      name: 'Ada Guest',
      slug: 'ada',
      weight: 2,
      start: null,
      end: null,
      timezone: null,
      page_id: null,
      updated_at: '2026-07-06',
      lect: { status: 'confirmed', name: { en: 'Ada' }, position: [{ organization_name: { en: 'Analytical Engines' } }] },
    },
    {
      id: 12,
      page_type: 'guest',
      name: 'Grace Guest',
      slug: 'grace',
      weight: 1,
      start: null,
      end: null,
      timezone: null,
      page_id: null,
      updated_at: '2026-07-05',
      lect: { status: 'declined', name: { en: 'Grace' }, position: [{ organization_name: { en: 'Navy' } }] },
    },
  ];

  it('matches search/path criteria like advanced search', () => {
    const result = filterAndSortPages(pages, [{ index: 1, term: 'navy', path: 'position[*].organization_name' }], 'AND', 'updated_at', 'DESC');
    expect(result.map((page) => page.id)).toEqual([12]);
  });

  it('supports NOT as base criterion minus exclusions', () => {
    const result = filterAndSortPages(pages, [
      { index: 1, term: 'guest', path: '' },
      { index: 2, term: 'declined', path: 'status' },
    ], 'NOT', 'name', 'ASC');
    expect(result.map((page) => page.id)).toEqual([11]);
  });
});

describe('admin sync', () => {
  it('requires the plugin secret for admin routes', async () => {
    const response = await plugin.fetch(new Request('https://plugin.test/__plugin/admin/sync'), env());
    expect(response.status).toBe(403);
  });

  it('renders the sync page as a client view without pre-export callback code', async () => {
    const response = await plugin.fetch(request('/__plugin/admin/sync?plugin_host=https%3A%2F%2Fplugin.example&page_types=guest&language=mis&spreadsheet_id=sheet-123'), env({ GOOGLE_SERVICE_ACCOUNT_EMAIL: 'sheets-bot@project.iam.gserviceaccount.com' }));
    const data = await response.json() as {
      pluginHost: string;
      adminScriptSrc: string;
      serviceAccountEmail: string;
      limit: number;
      criteriaRows: Array<{ index: number; search: string; path: string }>;
      nextCriterionIndex: number;
    };

    expect(response.headers.get('x-cms-client-view')).toBe('1');
    expect(response.headers.get('x-cms-view-path')).toBe('/templates/sync.json');
    expect(data.pluginHost).toBe('https://plugin.example');
    expect(data.serviceAccountEmail).toBe('sheets-bot@project.iam.gserviceaccount.com');
    expect(data.limit).toBe(500);
    expect(data.criteriaRows).toEqual([{ index: 1, search: '', path: '' }]);
    expect(data.nextCriterionIndex).toBe(2);
    expect('callbackToken' in data).toBe(false);
    expect('appScriptCode' in data).toBe(false);
    expect(data.adminScriptSrc).toBe('/admin/plugins/google-sheet/assets/sheet-sync-admin.js');
  });

  it('prefills plugin host from the public request host but not localhost', async () => {
    const publicResponse = await plugin.fetch(request('/__plugin/admin/sync', {
      headers: {
        'x-forwarded-host': 'cms.eventuai.com',
        'x-forwarded-proto': 'https',
      },
    }), env());
    const publicData = await publicResponse.json() as { pluginHost: string };
    expect(publicData.pluginHost).toBe('https://cms.eventuai.com');

    const localHeaders = new Headers({
      'x-plugin-secret': 'shared-secret',
      'x-cms-user': JSON.stringify({ id: 'u1', role: 'admin' }),
    });
    const localResponse = await plugin.fetch(new Request('http://127.0.0.1:8788/__plugin/admin/sync', { headers: localHeaders }), env());
    const localData = await localResponse.json() as { pluginHost: string };
    expect(localData.pluginHost).toBe('');
  });

  it('never embeds callback code or the raw webhook secret on the sync page', async () => {
    const noSheet = await plugin.fetch(request('/__plugin/admin/sync'), env());
    const noSheetData = await noSheet.json() as Record<string, unknown>;
    expect('callbackToken' in noSheetData).toBe(false);
    expect('appScriptCode' in noSheetData).toBe(false);
    expect(JSON.stringify(noSheetData)).not.toContain('sheet-secret');

    const editor = await plugin.fetch(request('/__plugin/admin/sync?spreadsheet_id=sheet-123', {}, 'editor'), env());
    const editorData = await editor.json() as Record<string, unknown>;
    expect('callbackToken' in editorData).toBe(false);
    expect('appScriptCode' in editorData).toBe(false);
    expect(JSON.stringify(editorData)).not.toContain('sheet-secret');
  });

  it('derives criteria rows and the next index from whatever search/path params are present', async () => {
    const response = await plugin.fetch(request('/__plugin/admin/sync?search3=vip&path3=status&limit=2000'), env());
    const data = await response.json() as {
      criteriaRows: Array<{ index: number; search: string; path: string }>;
      nextCriterionIndex: number;
      limit: number;
    };

    expect(data.criteriaRows).toEqual([{ index: 3, search: 'vip', path: 'status' }]);
    expect(data.nextCriterionIndex).toBe(4);
    expect(data.limit).toBe(2000);
  });

  it('serves the sync client view files and admin asset', async () => {
    const template = await plugin.fetch(request('/__plugin/admin/views/templates/sync.json'), env());
    const resultTemplate = await plugin.fetch(request('/__plugin/admin/views/templates/result.json'), env());
    const previewTemplate = await plugin.fetch(request('/__plugin/admin/views/templates/preview.json'), env());
    const section = await plugin.fetch(request('/__plugin/admin/views/sections/sync.liquid'), env());
    const resultSection = await plugin.fetch(request('/__plugin/admin/views/sections/result.liquid'), env());
    const previewSection = await plugin.fetch(request('/__plugin/admin/views/sections/preview.liquid'), env());
    const asset = await plugin.fetch(new Request('https://plugin.test/assets/sheet-sync-admin.js'), env());

    expect(template.headers.get('content-type')).toContain('application/json');
    expect(await template.text()).toContain('"sync"');
    expect(resultTemplate.headers.get('content-type')).toContain('application/json');
    expect(await resultTemplate.text()).toContain('"result"');
    expect(previewTemplate.headers.get('content-type')).toContain('application/json');
    expect(await previewTemplate.text()).toContain('"preview"');
    const sectionHtml = await section.text();
    expect(sectionHtml).toContain('data-sheet-plugin-host');
    expect(sectionHtml).toContain('data-sheet-spreadsheet-id');
    expect(sectionHtml).toContain('data-sheet-page-types');
    expect(sectionHtml).toContain('name="plugin_host"');
    expect(sectionHtml).toContain('Preview');
    expect(sectionHtml).not.toContain('data-sheet-apps-script');
    expect(sectionHtml).not.toContain('<pre');
    expect(sectionHtml).not.toContain('data-sheet-language');
    expect(sectionHtml).not.toContain('>Language<');
    expect(sectionHtml).not.toContain('Export to Sheet');
    const resultSectionHtml = await resultSection.text();
    expect(resultSectionHtml).toContain('data-sheet-copy-block');
    expect(resultSectionHtml).toContain('data-sheet-copy-code');
    expect(resultSectionHtml).toContain('data-sheet-copy-source');
    expect(resultSectionHtml).toContain('{{ adminScriptSrc | escape }}');
    const previewSectionHtml = await previewSection.text();
    expect(previewSectionHtml).toContain('{{ previewHtml }}');
    expect(previewSectionHtml).toContain('{{ adminScriptSrc | escape }}');
    expect(asset.headers.get('content-type')).toContain('text/javascript');
    const assetScript = await asset.text();
    expect(assetScript).toContain('cms-plugin-google-sheet.pluginHost');
    expect(assetScript).toContain('cms-plugin-google-sheet.spreadsheetId');
    expect(assetScript).toContain('cms-plugin-google-sheet.pageTypes');
    expect(assetScript).toContain('localStorage.setItem');
    expect(assetScript).toContain('data-sheet-copy-code');
    expect(assetScript).toContain('navigator.clipboard.writeText');
    expect(assetScript).toContain('data-sheet-column-select-all');
    expect(assetScript).toContain('data-sheet-column-clear-all');
    expect(assetScript).toContain('data-sheet-column-checkbox');
    expect(assetScript).not.toContain('data-sheet-apps-script');
    expect(assetScript).not.toContain('SpreadsheetApp.getActive().getId()');
    expect(assetScript).not.toContain('rowNumbers: rowNumbers');
    expect(assetScript).not.toContain('getValues');
    expect(assetScript).not.toContain('CMS_PLUGIN_LANGUAGE');
  });

  it('blocks preview and export before contacting CMS or Google when personal-data reveal is denied', async () => {
    const outbound = vi.fn();
    vi.stubGlobal('fetch', outbound);
    for (const action of ['preview', 'export']) {
      for (const user of ['{"pii_reveal":false}', '{"pii_reveal":"true"}', '{}', 'invalid']) {
        const response = await plugin.fetch(request('/__plugin/admin', {
          method: 'POST', headers: { 'x-cms-user': user }, body: new URLSearchParams({ action }),
        }), env());
        expect(response.status).toBe(403);
      }
    }
    expect(outbound).not.toHaveBeenCalled();
  });

  it('previews export columns before writing to Google Sheets', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      const parsed = new URL(url);

      if (parsed.hostname === 'cms.test' && parsed.pathname === '/__cms/pages') {
        return Response.json({
          total: 1,
          pages: [{
            id: 11,
            page_type: 'guest',
            name: 'Ada Guest',
            slug: 'guest-ada',
            weight: 5,
            start: null,
            end: null,
            timezone: '+0800',
            page_id: null,
            updated_at: '2026-07-06',
            lect: { status: 'confirmed', name: { en: 'Ada' } },
          }],
        });
      }

      throw new Error(`Unexpected fetch ${url}`);
    }));

    const body = new URLSearchParams({ action: 'preview', page_types: 'guest', language: 'en' });
    const response = await plugin.fetch(request('/__plugin/admin/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    }), env());
    const data = await response.json() as { heading: string; previewHtml: string; adminScriptSrc: string };

    expect(response.status).toBe(200);
    expect(response.headers.get('x-cms-client-view')).toBe('1');
    expect(response.headers.get('x-cms-view-path')).toBe('/templates/preview.json');
    expect(data.heading).toBe('Preview export columns');
    expect(data.previewHtml).toContain('name="column:guest"');
    expect(data.previewHtml).not.toContain('value="page_type"');
    expect(data.previewHtml).toContain('value="@status"');
    expect(data.previewHtml).toMatch(/value="@status"[^>]*checked/);
    expect(data.previewHtml).toContain('Export selected columns');
    expect(data.previewHtml).toContain('type="button" data-sheet-column-select-all');
    expect(data.previewHtml).toContain('type="button" data-sheet-column-clear-all');
    expect(data.previewHtml).toContain('data-sheet-column-checkbox');
    expect(data.previewHtml).not.toContain('value="select_all:guest"');
    expect(data.previewHtml).not.toContain('value="clear_all:guest"');
    expect(data.adminScriptSrc).toBe('/admin/plugins/google-sheet/assets/sheet-sync-admin.js');
    expect(calls.every((url) => new URL(url).hostname === 'cms.test')).toBe(true);
  });

  it('exports configured page types to Google Sheets', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, init });
      const parsed = new URL(url);

      if (parsed.hostname === 'cms.test' && parsed.pathname === '/__cms/pages') {
        const type = parsed.searchParams.get('page_type');
        return Response.json({
          total: 1,
          pages: [{
            id: type === 'guest' ? 11 : 12,
            page_type: type,
            name: type === 'guest' ? 'Ada Guest' : 'Ada Contact',
            slug: `${type}-ada`,
            weight: 5,
            start: null,
            end: null,
            timezone: '+0800',
            page_id: null,
            updated_at: '2026-07-06',
            lect: type === 'guest'
              ? { _pointers: { mail_list: '44' }, status: 'confirmed', name: { en: 'Ada' }, position: [{ organization_name: { en: 'Analytical Engines' } }] }
              : { email: [{ email: 'ada@example.com' }] },
          }],
        });
      }

      if (parsed.hostname === 'sheets.googleapis.com' && parsed.pathname.endsWith('/values/%27guest%27%21A%3AZZ:clear')) {
        return Response.json({});
      }
      if (parsed.hostname === 'sheets.googleapis.com' && parsed.pathname.endsWith('/values/%27contact%27%21A%3AZZ:clear')) {
        return Response.json({});
      }
      if (parsed.hostname === 'sheets.googleapis.com' && parsed.pathname.includes('/values/')) {
        return Response.json({ updatedRows: 2 });
      }
      return Response.json({ sheets: [] });
    }));

    const body = new URLSearchParams({
      action: 'export',
      spreadsheet_id: 'sheet-123',
      page_types: 'guest,contact',
      language: 'en',
      plugin_host: 'https://plugin.example',
    });
    const response = await plugin.fetch(request('/__plugin/admin/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    }), env());
    const data = await response.json() as {
      heading: string;
      notice: { href: string; label: string };
      copyField: { label: string; value: string };
      copyCode: { label: string; value: string };
      table: { headers: string[]; rows: string[][] };
      adminScriptSrc: string;
    };

    expect(response.status).toBe(200);
    expect(response.headers.get('x-cms-client-view')).toBe('1');
    expect(response.headers.get('x-cms-view-path')).toBe('/templates/result.json');
    expect(data.heading).toBe('Export complete');
    expect(data.notice.label).toBe('sheet-123');
    expect(data.notice.href).toBe('https://docs.google.com/spreadsheets/d/sheet-123/edit');
    expect(data.copyField).toEqual({
      label: 'Published sheet URL',
      value: 'https://docs.google.com/spreadsheets/d/sheet-123/edit',
    });
    expect(data.copyCode.label).toBe('Apps Script callback');
    // The callback URL carries the minting tenant's ref so the shared callback
    // endpoint can route the import even after more tenants are added.
    expect(data.copyCode.value).toMatch(
      /const CMS_PLUGIN_CALLBACK_URL = 'https:\/\/plugin\.example\/__plugin\/sheets\/callback\?t=[0-9a-f]{16}';/,
    );
    expect(data.copyCode.value).toContain(`const CMS_PLUGIN_CALLBACK_TOKEN = '${await callbackToken('sheet-secret', 'sheet-123')}';`);
    expect(data.copyCode.value).not.toContain("'sheet-secret'");
    expect(data.table.headers).toEqual(['Page type', 'Fetched', 'Exported', 'Columns']);
    expect(data.table.rows).toEqual([
      ['guest', '1', '1', '14'],
      ['contact', '1', '1', '11'],
    ]);
    expect(data.adminScriptSrc).toBe('/admin/plugins/google-sheet/assets/sheet-sync-admin.js');
    const valueUpdates = calls.filter((call) => call.init?.method === 'PUT');
    expect(valueUpdates).toHaveLength(2);
    const guestBody = JSON.parse(String(valueUpdates[0].init?.body)) as { values: string[][] };
    expect(guestBody.values[0]).not.toContain('page_type');
    expect(guestBody.values[0]).toContain('*mail_list');
    expect(guestBody.values[0]).toContain('@status');
    expect(guestBody.values[0]).toContain('.name|en');
  });

  it('exports only pages matching submitted criteria', async () => {
    const cmsSearches: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url);
      if (parsed.hostname === 'cms.test' && parsed.pathname === '/__cms/pages/search') {
        cmsSearches.push(url);
        expect(init?.method).toBe('POST');
        const searchBody = JSON.parse(String(init?.body)) as {
          page_type: string;
          operator: string;
          sort: string;
          order: string;
          criteria: Array<{ index: number; term: string; path: string }>;
        };
        expect(searchBody.page_type).toBe('guest');
        expect(searchBody.operator).toBe('AND');
        expect(searchBody.sort).toBe('updated_at');
        expect(searchBody.order).toBe('DESC');
        expect(searchBody.criteria).toEqual([{ index: 1, term: 'confirmed', path: 'status' }]);
        return Response.json({
          total: 1,
          pages: [
            {
              id: 11, page_type: 'guest', name: 'Ada Guest', slug: 'ada', weight: 5,
              start: null, end: null, timezone: '+0800', page_id: null, updated_at: '2026-07-06',
              lect: { status: 'confirmed', name: { en: 'Ada' } },
            },
          ],
        });
      }
      if (parsed.hostname === 'cms.test' && parsed.pathname === '/__cms/pages') {
        throw new Error('Criteria exports should use the CMS search API, not list-all filtering.');
      }
      if (parsed.hostname === 'sheets.googleapis.com' && parsed.pathname.includes('/values/') && init?.method === 'PUT') {
        const payload = JSON.parse(String(init.body)) as { values: string[][] };
        expect(payload.values.map((row) => row[0])).toEqual(['id', '11']);
        return Response.json({ updatedRows: 2 });
      }
      return Response.json({});
    }));

    const body = new URLSearchParams({
      action: 'export',
      spreadsheet_id: 'sheet-123',
      page_types: 'guest',
      language: 'en',
      search1: 'confirmed',
      path1: 'status',
      operator: 'AND',
    });
    const response = await plugin.fetch(request('/__plugin/admin/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    }), env());
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('1');
    expect(cmsSearches).toHaveLength(1);
  });

  it('exports only selected preview columns', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url);
      if (parsed.hostname === 'cms.test' && parsed.pathname === '/__cms/pages') {
        return Response.json({
          total: 1,
          pages: [{
            id: 11,
            page_type: 'guest',
            name: 'Ada Guest',
            slug: 'ada',
            weight: 5,
            start: null,
            end: null,
            timezone: '+0800',
            page_id: null,
            updated_at: '2026-07-06',
            lect: { status: 'confirmed', name: { en: 'Ada' }, hidden: 'skip me' },
          }],
        });
      }
      if (parsed.hostname === 'sheets.googleapis.com' && parsed.pathname.includes('/values/') && init?.method === 'PUT') {
        const payload = JSON.parse(String(init.body)) as { values: string[][] };
        expect(payload.values[0]).toEqual(['id', 'name', '@status', '_signature']);
        expect(payload.values[1].slice(0, 3)).toEqual(['11', 'Ada Guest', 'confirmed']);
        expect(payload.values[1][3]).toMatch(/^[A-Za-z0-9_-]{10}$/);
        return Response.json({ updatedRows: 2 });
      }
      return Response.json({});
    }));

    const body = new URLSearchParams({
      action: 'export',
      spreadsheet_id: 'sheet-123',
      page_types: 'guest',
      language: 'en',
      columns_configured: '1',
    });
    body.append('column:guest', 'id');
    body.append('column:guest', 'name');
    body.append('column:guest', '@status');
    const response = await plugin.fetch(request('/__plugin/admin/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    }), env());
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('3');
  });

  it('rejects export requests with no spreadsheet id instead of silently creating one', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('No Google or CMS request should be made without a spreadsheet id');
    }));

    const body = new URLSearchParams({ action: 'export', page_types: 'guest', language: 'en' });
    const response = await plugin.fetch(request('/__plugin/admin/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    }), env());
    const html = await response.text();

    expect(response.status).toBe(400);
    expect(html).toContain('spreadsheet');
  });

  it('caps fetched and exported pages at the configured limit instead of pulling everything', async () => {
    const pageFetches: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url);

      if (parsed.hostname === 'cms.test' && parsed.pathname === '/__cms/pages') {
        pageFetches.push(url);
        const offset = Number(parsed.searchParams.get('offset'));
        const limit = Number(parsed.searchParams.get('limit'));
        const pages = Array.from({ length: limit }, (_unused, index) => ({
          id: offset + index + 1,
          page_type: 'guest',
          name: `Guest ${offset + index + 1}`,
          slug: `guest-${offset + index + 1}`,
          weight: 1,
          start: null,
          end: null,
          timezone: null,
          page_id: null,
          updated_at: '2026-07-06',
          lect: {},
        }));
        return Response.json({ total: 12, pages });
      }
      if (parsed.hostname === 'sheets.googleapis.com' && parsed.pathname.includes('/values/') && init?.method === 'PUT') {
        const payload = JSON.parse(String(init.body)) as { values: string[][] };
        expect(payload.values).toHaveLength(3);
        return Response.json({ updatedRows: 3 });
      }
      return Response.json({});
    }));

    const body = new URLSearchParams({ action: 'export', spreadsheet_id: 'sheet-123', page_types: 'guest', language: 'en', limit: '2' });
    const response = await plugin.fetch(request('/__plugin/admin/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    }), env());

    expect(response.status).toBe(200);
    expect(pageFetches).toHaveLength(1);
    const requestedLimit = new URL(pageFetches[0]).searchParams.get('limit');
    expect(requestedLimit).toBe('2');
  });

  it('imports rows whose _signature matches the current CMS page, then renews the signature cell', async () => {
    const rowHash = await guestRowSignature();
    const cmsUpdates: Array<{ id: string; body: Record<string, unknown> }> = [];
    const batchUpdates: Array<Record<string, unknown>> = [];
    const savedPage = { ...guestPage, name: 'Ada Guest', lect: { status: 'confirmed', name: { en: 'Ada' } } };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url);
      if (parsed.hostname === 'sheets.googleapis.com' && parsed.pathname.endsWith('/values:batchUpdate')) {
        batchUpdates.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({});
      }
      if (parsed.hostname === 'sheets.googleapis.com' && parsed.pathname.includes('/values/')) {
        return Response.json({
          values: [
            ['id', 'page_type', 'name', 'slug', 'weight', '*mail_list', '@status', '.name|en', '_signature'],
            ['11', 'guest', 'Ada Guest', 'ada-guest', '9', '44', 'confirmed', 'Ada', rowHash],
          ],
        });
      }
      const pageMatch = parsed.pathname.match(/^\/__cms\/pages\/(\d+)$/);
      if (parsed.hostname === 'cms.test' && pageMatch && init?.method === 'PUT') {
        cmsUpdates.push({ id: pageMatch[1], body: JSON.parse(String(init.body)) as Record<string, unknown> });
        return Response.json({ page: savedPage });
      }
      if (parsed.hostname === 'cms.test' && pageMatch) {
        return Response.json({ page: guestPage });
      }
      return Response.json({});
    }));

    const body = new URLSearchParams({ action: 'import', spreadsheet_id: 'sheet-123', page_types: 'guest', language: 'en' });
    const response = await plugin.fetch(request('/__plugin/admin/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    }), env());

    expect(response.status).toBe(200);
    expect(cmsUpdates).toHaveLength(1);
    expect(cmsUpdates[0].id).toBe('11');
    expect(cmsUpdates[0].body).toMatchObject({
      page_type: 'guest',
      name: 'Ada Guest',
      slug: 'ada-guest',
      weight: 9,
      version_action: 'update from google sheet',
      lect: { _pointers: { mail_list: '44' }, status: 'confirmed', name: { en: 'Ada' } },
    });

    const renewedHash = pageSignature(await pageHash('shared-secret', 'sheet-123', savedPage));
    expect(batchUpdates).toHaveLength(1);
    expect(batchUpdates[0]).toMatchObject({
      valueInputOption: 'RAW',
      data: [{ range: "'guest'!I2", values: [[renewedHash]] }],
    });
  });

  it('skips rows whose _signature no longer matches the CMS page', async () => {
    const staleHash = pageSignature(await pageHash('shared-secret', 'sheet-123', { ...guestPage, lect: { status: 'older-state' } }));
    const cmsWrites: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url);
      if (parsed.hostname === 'sheets.googleapis.com' && parsed.pathname.includes('/values/')) {
        return Response.json({
          values: [
            ['id', 'name', '@status', '_signature'],
            ['11', 'Ada Guest', 'confirmed', staleHash],
          ],
        });
      }
      const pageMatch = parsed.pathname.match(/^\/__cms\/pages\/(\d+)$/);
      if (parsed.hostname === 'cms.test' && pageMatch && init?.method === 'PUT') {
        cmsWrites.push(pageMatch[1]);
        return Response.json({ page: guestPage });
      }
      if (parsed.hostname === 'cms.test' && pageMatch) {
        return Response.json({ page: guestPage });
      }
      return Response.json({});
    }));

    const body = new URLSearchParams({ action: 'import', spreadsheet_id: 'sheet-123', page_types: 'guest', language: 'en' });
    const response = await plugin.fetch(request('/__plugin/admin/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    }), env());
    const html = await response.text();

    expect(response.status).toBe(409);
    expect(cmsWrites).toHaveLength(0);
    expect(html).toContain('conflict');
  });

  it('skips rows without a _signature token', async () => {
    const cmsWrites: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url);
      if (parsed.hostname === 'sheets.googleapis.com' && parsed.pathname.includes('/values/')) {
        return Response.json({
          values: [
            ['id', 'name', '@status'],
            ['11', 'Ada Guest', 'confirmed'],
          ],
        });
      }
      if (parsed.hostname === 'cms.test' && init?.method === 'PUT') {
        cmsWrites.push(parsed.pathname);
        return Response.json({ page: guestPage });
      }
      return Response.json({ page: guestPage });
    }));

    const body = new URLSearchParams({ action: 'import', spreadsheet_id: 'sheet-123', page_types: 'guest', language: 'en' });
    const response = await plugin.fetch(request('/__plugin/admin/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    }), env());
    const html = await response.text();

    expect(response.status).toBe(409);
    expect(cmsWrites).toHaveLength(0);
    expect(html).toContain('missing _signature');
  });

  it('skips rows whose id points at a page of a different type', async () => {
    const contactPage = { ...guestPage, id: 42, page_type: 'contact' };
    const rowHash = pageSignature(await pageHash('shared-secret', 'sheet-123', contactPage));
    const cmsWrites: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url);
      if (parsed.hostname === 'sheets.googleapis.com' && parsed.pathname.includes('/values/')) {
        return Response.json({
          values: [
            ['id', 'name', '_signature'],
            ['42', 'Hijacked', rowHash],
          ],
        });
      }
      const pageMatch = parsed.pathname.match(/^\/__cms\/pages\/(\d+)$/);
      if (parsed.hostname === 'cms.test' && pageMatch && init?.method === 'PUT') {
        cmsWrites.push(pageMatch[1]);
        return Response.json({ page: contactPage });
      }
      if (parsed.hostname === 'cms.test' && pageMatch) {
        return Response.json({ page: contactPage });
      }
      return Response.json({});
    }));

    const body = new URLSearchParams({ action: 'import', spreadsheet_id: 'sheet-123', page_types: 'guest', language: 'en' });
    const response = await plugin.fetch(request('/__plugin/admin/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    }), env());
    const html = await response.text();

    expect(response.status).toBe(409);
    expect(cmsWrites).toHaveLength(0);
    expect(html).toContain('not a &quot;guest&quot; page');
  });

  async function callback(overrides: Partial<PluginEnv>) {
    const calls: Array<{ call: string; token: string | null }> = [];
    const cells: unknown[] = [];
    const saved = { ...guestPage, lect: { ...guestPage.lect, status: 'confirmed' } };
    let current = guestPage;
    const row = await guestRowSignature();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname === 'sheets.googleapis.com') {
        if (url.pathname.endsWith('/values:batchUpdate')) {
          cells.push(JSON.parse(String(init?.body)));
          return Response.json({});
        }
        return Response.json({ valueRanges: [
          { values: [['id', 'page_type', 'name', '@status', '_signature']] },
          { values: [['11', 'guest', 'Ada Guest', 'confirmed', row]] },
        ] });
      }
      calls.push({ call: `${init?.method ?? 'GET'} ${url.pathname}`, token: new Headers(init?.headers).get('x-cms-service-token') });
      if (url.pathname === '/__cms/protocol') return Response.json(PROTOCOL);
      if (init?.method !== 'PUT') return Response.json({ page: current });
      current = saved;
      // The CMS hides contact details in its answer to a job's write.
      return Response.json({ page: { ...saved, name: '***', slug: '***' } });
    }));
    const response = await plugin.fetch(new Request('https://plugin.test/__plugin/sheets/callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sheet-webhook-secret': await callbackToken('sheet-secret', 'sheet-123') },
      body: JSON.stringify({ spreadsheetId: 'sheet-123', pageType: 'guest', rowNumbers: [2] }),
    }), env(overrides));
    return { response, calls, cells, saved };
  }

  it('proves a callback import with the service token and signs the values the CMS really holds', async () => {
    const { response, calls, cells, saved } = await callback({});
    expect(response.status).toBe(200);
    expect(calls).toEqual([
      { call: 'GET /__cms/protocol', token: null },
      { call: 'GET /__cms/pages/11', token: SERVICE_TOKEN },
      { call: 'PUT /__cms/pages/11', token: SERVICE_TOKEN },
      { call: 'GET /__cms/pages/11', token: SERVICE_TOKEN },
    ]);
    expect(JSON.stringify(cells)).toContain(pageSignature(await pageHash('shared-secret', 'sheet-123', saved)));
  });

  it('imports nothing from a callback without a service token', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { response, calls } = await callback({ SERVICE_TOKEN_IMPORT: undefined });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'import_not_authorized' });
    expect(calls).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('SERVICE_TOKEN_IMPORT is missing'));
    log.mockRestore();
  });

  it('imports verified rows from an authenticated sheet callback', async () => {
    const rowHash = await guestRowSignature();
    const cmsUpdates: Array<{ id: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url);
      if (parsed.hostname === 'sheets.googleapis.com' && parsed.pathname.endsWith('/values:batchGet')) {
        return Response.json({
          valueRanges: [
            { values: [['id', 'page_type', 'name', '.name|mis', '@status', '_signature']] },
            { values: [['11', 'guest', 'Ada Guest', 'Ada default', 'confirmed', rowHash]] },
          ],
        });
      }
      if (parsed.hostname === 'sheets.googleapis.com' && parsed.pathname.endsWith('/values:batchUpdate')) {
        return Response.json({});
      }
      if (parsed.hostname === 'sheets.googleapis.com' && parsed.pathname.includes('/values/')) {
        return Response.json({
          values: [
            ['id', 'page_type', 'name', '.name|mis', '@status', '_signature'],
            ['11', 'guest', 'Ada Guest', 'Ada default', 'confirmed', rowHash],
          ],
        });
      }
      const pageMatch = parsed.pathname.match(/^\/__cms\/pages\/(\d+)$/);
      if (parsed.hostname === 'cms.test' && pageMatch && init?.method === 'PUT') {
        cmsUpdates.push({ id: pageMatch[1], body: JSON.parse(String(init.body)) as Record<string, unknown> });
        return Response.json({ page: guestPage });
      }
      if (parsed.hostname === 'cms.test' && pageMatch) {
        return Response.json({ page: guestPage });
      }
      return Response.json(PROTOCOL);
    }));

    const response = await plugin.fetch(new Request('https://plugin.test/__plugin/sheets/callback', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-sheet-webhook-secret': await callbackToken('sheet-secret', 'sheet-123'),
      },
      body: JSON.stringify({ spreadsheetId: 'sheet-123', pageType: 'guest', rowNumbers: [2] }),
    }), env());
    const result = await response.json() as { ok: boolean };

    expect(response.status).toBe(200);
    expect(result.ok).toBe(true);
    expect(cmsUpdates).toHaveLength(1);
    expect(cmsUpdates[0]).toMatchObject({
      id: '11',
      body: {
        page_type: 'guest',
        name: 'Ada Guest',
        version_action: 'update from google sheet',
        lect: { name: { mis: 'Ada default' }, status: 'confirmed' },
      },
    });
  });

  it('ignores row payloads posted to the callback and re-reads the sheet instead', async () => {
    const rowHash = await guestRowSignature();
    const cmsUpdates: Array<{ id: string; body: Record<string, unknown> }> = [];
    let sheetReads = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url);
      if (parsed.hostname === 'sheets.googleapis.com' && parsed.pathname.endsWith('/values:batchGet')) {
        sheetReads += 1;
        return Response.json({
          valueRanges: [
            { values: [['id', 'name', '@status', '_signature']] },
            { values: [['11', 'Ada Guest', 'confirmed', rowHash]] },
          ],
        });
      }
      if (parsed.hostname === 'sheets.googleapis.com' && parsed.pathname.endsWith('/values:batchUpdate')) {
        return Response.json({});
      }
      if (parsed.hostname === 'sheets.googleapis.com' && parsed.pathname.includes('/values/')) {
        sheetReads += 1;
        return Response.json({
          values: [
            ['id', 'name', '@status', '_signature'],
            ['11', 'Ada Guest', 'confirmed', rowHash],
          ],
        });
      }
      const pageMatch = parsed.pathname.match(/^\/__cms\/pages\/(\d+)$/);
      if (parsed.hostname === 'cms.test' && pageMatch && init?.method === 'PUT') {
        cmsUpdates.push({ id: pageMatch[1], body: JSON.parse(String(init.body)) as Record<string, unknown> });
        return Response.json({ page: guestPage });
      }
      if (parsed.hostname === 'cms.test' && pageMatch) {
        return Response.json({ page: guestPage });
      }
      return Response.json(PROTOCOL);
    }));

    const response = await plugin.fetch(new Request('https://plugin.test/__plugin/sheets/callback', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-sheet-webhook-secret': await callbackToken('sheet-secret', 'sheet-123'),
      },
      body: JSON.stringify({
        spreadsheetId: 'sheet-123',
        sheetName: 'guest',
        rowNumbers: [2],
        headers: ['id', 'name'],
        rows: [['999', 'Injected via payload']],
      }),
    }), env());
    const result = await response.json() as { ok: boolean };

    expect(response.status).toBe(200);
    expect(result.ok).toBe(true);
    expect(sheetReads).toBe(1);
    expect(cmsUpdates).toHaveLength(1);
    expect(cmsUpdates[0].id).toBe('11');
    expect(JSON.stringify(cmsUpdates[0].body)).not.toContain('Injected via payload');
  });

  it('accepts callbacks authenticated with the per-spreadsheet token', async () => {
    const rowHash = await guestRowSignature();
    const cmsUpdates: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url);
      if (parsed.hostname === 'sheets.googleapis.com' && parsed.pathname.endsWith('/values:batchGet')) {
        return Response.json({
          valueRanges: [
            { values: [['id', 'name', '@status', '_signature']] },
            { values: [['11', 'Ada Guest', 'confirmed', rowHash]] },
          ],
        });
      }
      if (parsed.hostname === 'sheets.googleapis.com' && parsed.pathname.endsWith('/values:batchUpdate')) {
        return Response.json({});
      }
      if (parsed.hostname === 'sheets.googleapis.com' && parsed.pathname.includes('/values/')) {
        return Response.json({
          values: [
            ['id', 'name', '@status', '_signature'],
            ['11', 'Ada Guest', 'confirmed', rowHash],
          ],
        });
      }
      const pageMatch = parsed.pathname.match(/^\/__cms\/pages\/(\d+)$/);
      if (parsed.hostname === 'cms.test' && pageMatch && init?.method === 'PUT') {
        cmsUpdates.push(pageMatch[1]);
        return Response.json({ page: guestPage });
      }
      if (parsed.hostname === 'cms.test' && pageMatch) {
        return Response.json({ page: guestPage });
      }
      return Response.json(PROTOCOL);
    }));

    const response = await plugin.fetch(new Request('https://plugin.test/__plugin/sheets/callback', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-sheet-webhook-secret': await callbackToken('sheet-secret', 'sheet-123'),
      },
      body: JSON.stringify({ spreadsheetId: 'sheet-123', pageType: 'guest', rowNumbers: [2] }),
    }), env());

    expect(response.status).toBe(200);
    expect(cmsUpdates).toEqual(['11']);
  });

  it('re-reads only the rows a callback reports as changed, via batchGet', async () => {
    const rowHash = await guestRowSignature();
    let batchGetRanges: string[] = [];
    let fullSheetReads = 0;
    let renewedRange = '';
    const cmsUpdates: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url);
      if (parsed.hostname === 'sheets.googleapis.com' && parsed.pathname.endsWith('/values:batchGet')) {
        batchGetRanges = parsed.searchParams.getAll('ranges');
        return Response.json({
          valueRanges: [
            { values: [['id', 'name', '@status', '_signature']] },
            { values: [['11', 'Ada Guest', 'confirmed', rowHash]] },
          ],
        });
      }
      if (parsed.hostname === 'sheets.googleapis.com' && parsed.pathname.endsWith('/values:batchUpdate')) {
        const payload = JSON.parse(String(init?.body)) as { data: Array<{ range: string }> };
        renewedRange = payload.data[0]?.range ?? '';
        return Response.json({});
      }
      if (parsed.hostname === 'sheets.googleapis.com' && parsed.pathname.includes('/values/')) {
        fullSheetReads += 1;
        return Response.json({ values: [] });
      }
      const pageMatch = parsed.pathname.match(/^\/__cms\/pages\/(\d+)$/);
      if (parsed.hostname === 'cms.test' && pageMatch && init?.method === 'PUT') {
        cmsUpdates.push(pageMatch[1]);
        return Response.json({ page: guestPage });
      }
      if (parsed.hostname === 'cms.test' && pageMatch) {
        return Response.json({ page: guestPage });
      }
      return Response.json(PROTOCOL);
    }));

    const response = await plugin.fetch(new Request('https://plugin.test/__plugin/sheets/callback', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-sheet-webhook-secret': await callbackToken('sheet-secret', 'sheet-123'),
      },
      body: JSON.stringify({ spreadsheetId: 'sheet-123', pageType: 'guest', rowNumbers: [5, 5, 1] }),
    }), env());

    expect(response.status).toBe(200);
    expect(fullSheetReads).toBe(0);
    // Header row plus the one changed data row (deduped, header-row 1 dropped).
    expect(batchGetRanges).toEqual(["'guest'!1:1", "'guest'!5:5"]);
    expect(cmsUpdates).toEqual(['11']);
    // _signature is column 4 (D); the renewal must target the actual changed row 5.
    expect(renewedRange).toBe("'guest'!D5");
  });

  it('rejects a token issued for a different spreadsheet', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('No upstream request should be made for a rejected callback');
    }));

    const response = await plugin.fetch(new Request('https://plugin.test/__plugin/sheets/callback', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-sheet-webhook-secret': await callbackToken('sheet-secret', 'other-sheet'),
      },
      body: JSON.stringify({ spreadsheetId: 'sheet-123', pageType: 'guest', rowNumbers: [2] }),
    }), env());

    expect(response.status).toBe(403);
  });

  it('rejects callbacks authenticated with the raw webhook secret', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('No upstream request should be made for a rejected callback');
    }));

    const response = await plugin.fetch(new Request('https://plugin.test/__plugin/sheets/callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sheet-webhook-secret': 'sheet-secret' },
      body: JSON.stringify({ spreadsheetId: 'sheet-123', pageType: 'guest', rowNumbers: [2] }),
    }), env());

    expect(response.status).toBe(403);
  });

  it('rejects unauthenticated sheet callbacks', async () => {
    const response = await plugin.fetch(new Request('https://plugin.test/__plugin/sheets/callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ spreadsheetId: 'sheet-123', pageType: 'guest', rowNumbers: [2] }),
    }), env());

    expect(response.status).toBe(403);
  });

  it('rejects callbacks that omit row numbers', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('No upstream request should be made for an invalid callback');
    }));

    const response = await plugin.fetch(new Request('https://plugin.test/__plugin/sheets/callback', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-sheet-webhook-secret': await callbackToken('sheet-secret', 'sheet-123'),
      },
      body: JSON.stringify({ spreadsheetId: 'sheet-123', pageType: 'guest' }),
    }), env());
    const result = await response.json() as { error: string };

    expect(response.status).toBe(400);
    expect(result.error).toBe('Callback payload must include rowNumbers.');
  });

  it('no longer accepts the webhook secret as a query parameter', async () => {
    const response = await plugin.fetch(new Request('https://plugin.test/__plugin/sheets/callback?secret=sheet-secret', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ spreadsheetId: 'sheet-123', pageType: 'guest', rowNumbers: [2] }),
    }), env());

    expect(response.status).toBe(403);
  });

  it('surfaces CMS write-scope failures instead of reporting a clean import', async () => {
    const rowHash = await guestRowSignature();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url);
      if (parsed.hostname === 'sheets.googleapis.com' && parsed.pathname.includes('/values/')) {
        return Response.json({
          values: [
            ['id', 'page_type', 'name', '@status', '_signature'],
            ['11', 'guest', 'Ada Guest', 'confirmed', rowHash],
          ],
        });
      }
      if (parsed.hostname === 'cms.test' && parsed.pathname === '/__cms/pages/11' && init?.method === 'PUT') {
        return Response.json({ error: 'forbidden_page_type' }, { status: 403 });
      }
      if (parsed.hostname === 'cms.test' && parsed.pathname === '/__cms/pages/11') {
        return Response.json({ page: guestPage });
      }
      return Response.json({});
    }));

    const body = new URLSearchParams({ action: 'import', spreadsheet_id: 'sheet-123', page_types: 'guest', language: 'en' });
    const response = await plugin.fetch(request('/__plugin/admin/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    }), env());
    const html = await response.text();

    expect(response.status).toBe(409);
    expect(html).toContain('Import needs attention');
    expect(html).toContain('forbidden_page_type');
    expect(html).toContain('Updated');
    expect(html).toContain('Skipped');
  });
});

it('proves the user to the CMS, and never follows a redirect', async () => {
  const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({ pages: [], total: 0 }));
  vi.stubGlobal('fetch', fetcher);
  const search = { limit: 1, criteria: [{ index: 1, term: 'jane', path: 'email' }], operator: 'AND', sort: 'updated_at', order: 'DESC' } as Parameters<CmsClient['searchAll']>[1];
  await new CmsClient(env(), 'u1', actingToken(request('/', { headers: { 'x-cms-user': '{"id":"u1","acting_token":"signed"}' } }))).searchAll('guest', search);
  await new CmsClient(env(), 'u1', actingToken(request('/'))).searchAll('guest', search);
  expect(fetcher.mock.calls.map(([, init]) => new Headers(init?.headers).get('x-acting-user-token'))).toEqual(['signed', null]);
  for (const [, init] of fetcher.mock.calls) expect(init?.redirect).toBe('manual');
});
