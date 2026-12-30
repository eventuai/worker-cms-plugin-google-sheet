import { signedCmsFetch, type CmsProtocol } from '@lionrockjs/worker-cms-plugin';
import { takesJobToken } from './job-token';
import type { CmsPage, CmsPageInput, PluginEnv, SyncCriterion, SyncOperator, SyncOrder, SyncSort } from './types';

export class CmsApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    public method: string,
    public path: string,
  ) {
    super(`CMS API ${method} ${path} ${status}: ${code}`);
    this.name = 'CmsApiError';
  }
}

export class CmsNotConfiguredError extends Error {
  constructor() {
    super('Set CMS_URL and PLUGIN_SECRET so the plugin can reach the CMS page API.');
    this.name = 'CmsNotConfiguredError';
  }
}

/** The CMS masked this page's name and contact details. No real slug holds asterisks. */
export const isHidden = (page: CmsPage): boolean => page.slug === '***';

/** Masks must not reach a spreadsheet, or be compared with one. */
export class HiddenPagesError extends Error {
  constructor(pageType: string) {
    super(`The CMS hides names and contact details of "${pageType}" pages. An administrator must approve "See real names and contact details" for ${pageType} under Plugins → Google Sheet Sync → Page types, and you need permission to reveal personal data.`);
    this.name = 'HiddenPagesError';
  }
}

/** The CMS-signed proof of who is using the admin, or null. Opaque; never logged. */
export function actingToken(request: Request): string | null {
  try {
    const user = JSON.parse(request.headers.get('x-cms-user') ?? '') as { acting_token?: unknown } | null;
    return typeof user?.acting_token === 'string' && user.acting_token ? user.acting_token : null;
  } catch {
    return null;
  }
}

export class CmsClient {
  private readonly base: string;
  private readonly secret: string;
  private readonly actingUserId: string | null;
  private jobProof?: string;

  /** `actingUserToken` proves the id, which the CMS needs before it matches fields labelled as PII. */
  constructor(env: PluginEnv, actingUserId: string | null = null, private readonly actingUserToken: string | null = null) {
    if (!env.CMS_URL || !env.PLUGIN_SECRET) throw new CmsNotConfiguredError();
    this.base = env.CMS_URL.replace(/\/+$/, '');
    this.secret = env.PLUGIN_SECRET;
    this.actingUserId = actingUserId;
  }

  /** Proves an edit callback, which compares real contact details, without a user (job-token.ts). */
  asJob(token: string | undefined): this {
    this.jobProof = token;
    return this;
  }

  get isJob(): boolean {
    return this.jobProof !== undefined;
  }

  async getProtocol(): Promise<CmsProtocol> {
    return this.json(await this.call('GET', '/protocol'), 'GET', '/protocol');
  }

  // `limit` is the total page cap, not just the per-request batch size — each
  // HTTP call still fetches at most 500 rows (the CMS API's own ceiling), but
  // the loop stops once `limit` pages have been collected.
  async listAll(pageType: string, limit = 500): Promise<CmsPage[]> {
    const cap = Math.max(1, Math.floor(limit));
    const batchSize = Math.min(cap, 500);
    const pages: CmsPage[] = [];
    for (let offset = 0; pages.length < cap; offset += batchSize) {
      const requestSize = Math.min(batchSize, cap - pages.length);
      const params = new URLSearchParams({ page_type: pageType, limit: String(requestSize), offset: String(offset) });
      const path = `/pages?${params}`;
      const result = await this.json<{ pages: CmsPage[]; total: number }>(await this.call('GET', path), 'GET', path);
      pages.push(...result.pages);
      if (pages.length >= result.total || result.pages.length === 0) break;
    }
    return pages;
  }

  async searchAll(pageType: string, options: {
    limit: number;
    criteria: SyncCriterion[];
    operator: SyncOperator;
    sort: SyncSort;
    order: SyncOrder;
  }): Promise<{ pages: CmsPage[]; total: number }> {
    if (!options.criteria.length) {
      const pages = await this.listAll(pageType, options.limit);
      return { pages, total: pages.length };
    }

    const cap = Math.max(1, Math.floor(options.limit));
    const batchSize = Math.min(cap, 500);
    const pages: CmsPage[] = [];
    let total = 0;

    for (let page = 1; pages.length < cap; page += 1) {
      const body = {
        page_type: pageType,
        limit: batchSize,
        page,
        operator: options.operator,
        sort: options.sort,
        order: options.order,
        criteria: options.criteria.map((criterion) => ({
          index: criterion.index,
          term: criterion.term,
          path: criterion.path,
        })),
      };

      const path = '/pages/search';
      const result = await this.json<{ pages: CmsPage[]; total: number }>(await this.call('POST', path, body), 'POST', path);
      total = result.total;
      pages.push(...result.pages);
      if (pages.length >= result.total || result.pages.length === 0) break;
    }

    return { pages: pages.slice(0, cap), total };
  }

  async get(id: number): Promise<CmsPage> {
    const path = `/pages/${id}`;
    const result = await this.json<{ page: CmsPage }>(await this.call('GET', path), 'GET', path);
    return result.page;
  }

  async update(id: number, input: CmsPageInput): Promise<CmsPage> {
    const path = `/pages/${id}`;
    const result = await this.json<{ page: CmsPage }>(await this.call('PUT', path, input), 'PUT', path);
    return result.page;
  }

  private call(method: string, path: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = {
      'x-plugin-id': 'google-sheet',
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (this.actingUserId) headers['x-acting-user-id'] = this.actingUserId;
    if (this.actingUserToken) headers['x-acting-user-token'] = this.actingUserToken;
    const url = `${this.base}/__cms${path}`;
    if (this.jobProof && takesJobToken(method, url, true)) headers['x-cms-service-token'] = this.jobProof;
    return signedCmsFetch(this.secret, url, {
      redirect: 'manual',
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  private async json<T>(response: Response, method: string, path: string): Promise<T> {
    if (!response.ok) {
      const code = await response.text().then((text) => {
        try {
          const parsed = JSON.parse(text) as { error?: unknown };
          return typeof parsed.error === 'string' ? parsed.error : 'error';
        } catch {
          return text.replace(/\s+/g, ' ').trim().slice(0, 160) || 'error';
        }
      }).catch(() => 'error');
      throw new CmsApiError(response.status, code, method, path);
    }
    return response.json() as Promise<T>;
  }
}
