import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fixtureActions, type FixtureAction } from './fixture.js';

export interface Recorded {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage['headers'];
  body: string;
  json?: any;
}

interface Reply {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

/** A fake Action API and a fake OAuth 2.1 server on one ephemeral port. Endpoints are deliberately odd so nothing can be hard-coded. */
export class FakeApi {
  url = '';
  requests: Recorded[] = [];
  actions: FixtureAction[] = fixtureActions();
  etag = '"v1"';
  help: Record<string, unknown> = {
    'orders.orders.list': { does: 'Lists orders, newest first.', query: ['limit:number', 'status:string'], example: { limit: 5 }, surprise_key: { nested: [1, 2] } },
    'products.products.create': { does: 'Creates a product.', body: ['title*:string', 'price:number'], money: 'storage units' },
  };
  /** Valid access and refresh tokens. */
  accessTokens = new Set<string>();
  refreshTokens = new Set<string>();
  issued: string[] = [];
  expiresIn: number | undefined = 3600;
  clients = new Map<string, { redirect_uris: string[]; body: any }>();
  codes = new Map<string, { challenge: string; client_id: string; redirect_uri: string }>();
  /** Answer the next matching request yourself: return undefined to fall through. */
  intercept: ((r: Recorded) => Reply | undefined) | undefined;
  /** RFC 7009: advertise and serve a revocation endpoint. */
  revocation = false;
  revoked: string[] = [];
  /** RFC 9207: what the authorization response carries as `iss` (undefined: nothing), and whether the metadata promises it. */
  callbackIss: string | undefined;
  advertiseIss = false;
  /** Delay every POST answer by this long (timeout tests). */
  postDelayMs = 0;
  private n = 0;
  private server = createServer((req, res) => void this.handle(req, res).catch(() => res.destroy()));

  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  /** Requests to a path, optionally by method. */
  seen(path: string | RegExp, method?: string): Recorded[] {
    return this.requests.filter((r) => (typeof path === 'string' ? r.path === path : path.test(r.path)) && (!method || r.method === method));
  }

  issue(): { access_token: string; refresh_token: string } {
    const access_token = `fake-access-${++this.n}-${Math.random().toString(36).slice(2)}`;
    const refresh_token = `fake-refresh-${this.n}-${Math.random().toString(36).slice(2)}`;
    this.accessTokens.add(access_token);
    this.refreshTokens.add(refresh_token);
    this.issued.push(access_token, refresh_token);
    return { access_token, refresh_token };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.url);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    const rec: Recorded = { method: req.method ?? 'GET', path: url.pathname, query: url.searchParams, headers: req.headers, body };
    if (body && req.headers['content-type']?.includes('json')) rec.json = JSON.parse(body);
    this.requests.push(rec);
    if (this.postDelayMs && rec.method === 'POST') await new Promise((r) => setTimeout(r, this.postDelayMs));
    const reply = this.intercept?.(rec) ?? this.route(rec);
    const headers: Record<string, string> = { ...reply.headers };
    const payload = reply.body === undefined ? '' : JSON.stringify(reply.body);
    if (payload) headers['content-type'] = 'application/json';
    res.writeHead(reply.status, headers).end(payload);
  }

  private route(r: Recorded): Reply {
    const err = (status: number, code: string, message: string, extra: object = {}, headers?: Record<string, string>): Reply => ({ status, body: { error: { code, message, ...extra } }, headers });
    // ── OAuth ──
    if (r.path === '/.well-known/oauth-protected-resource') return { status: 200, body: { resource: `${this.url}/mcp`, authorization_servers: [this.url] } };
    if (r.path === '/.well-known/oauth-authorization-server') {
      return {
        status: 200,
        body: {
          issuer: this.url,
          authorization_endpoint: `${this.url}/o/authz`,
          token_endpoint: `${this.url}/o/tok`,
          registration_endpoint: `${this.url}/o/reg`,
          code_challenge_methods_supported: ['S256'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          token_endpoint_auth_methods_supported: ['none'],
          ...(this.revocation ? { revocation_endpoint: `${this.url}/o/revoke` } : {}),
          ...(this.advertiseIss ? { authorization_response_iss_parameter_supported: true } : {}),
        },
      };
    }
    if (r.path === '/o/reg' && r.method === 'POST') {
      const client_id = `client-${this.clients.size + 1}`;
      this.clients.set(client_id, { redirect_uris: r.json.redirect_uris, body: r.json });
      return { status: 201, body: { client_id, ...r.json } };
    }
    if (r.path === '/o/authz') {
      const q = r.query;
      const client = this.clients.get(q.get('client_id') ?? '');
      const redirect = q.get('redirect_uri') ?? '';
      // RFC 8252 §7.3: a loopback redirect matches whatever its port
      const portless = (u: string): string => u.replace(/^(http:\/\/127\.0\.0\.1):\d+/, '$1');
      if (!client || !client.redirect_uris.map(portless).includes(portless(redirect))) return { status: 400, body: { error: 'invalid_request', why: 'client or redirect_uri' } };
      if (q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge') || !q.get('state')) {
        return { status: 400, body: { error: 'invalid_request', why: 'pkce/state' } };
      }
      const code = `code-${Math.random().toString(36).slice(2)}`;
      this.codes.set(code, { challenge: q.get('code_challenge')!, client_id: q.get('client_id')!, redirect_uri: redirect });
      const iss = this.callbackIss === undefined ? '' : `&iss=${encodeURIComponent(this.callbackIss)}`;
      return { status: 302, headers: { location: `${redirect}?code=${code}&state=${encodeURIComponent(q.get('state')!)}${iss}` } };
    }
    if (r.path === '/o/revoke' && r.method === 'POST' && this.revocation) {
      const token = new URLSearchParams(r.body).get('token') ?? '';
      this.revoked.push(token);
      this.accessTokens.delete(token);
      this.refreshTokens.delete(token);
      return { status: 200 };
    }
    if (r.path === '/o/tok' && r.method === 'POST') {
      const f = new URLSearchParams(r.body);
      if (f.get('resource') !== `${this.url}/mcp`) return { status: 400, body: { error: 'invalid_target' } };
      if (f.get('grant_type') === 'authorization_code') {
        const c = this.codes.get(f.get('code') ?? '');
        const ok = c && c.client_id === f.get('client_id') && c.redirect_uri === f.get('redirect_uri') && createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url') === c.challenge;
        if (!ok) return { status: 400, body: { error: 'invalid_grant' } };
        this.codes.delete(f.get('code')!);
        return { status: 200, body: { ...this.issue(), token_type: 'Bearer', expires_in: this.expiresIn } };
      }
      if (f.get('grant_type') === 'refresh_token') {
        const rt = f.get('refresh_token') ?? '';
        if (!this.refreshTokens.has(rt) || !this.clients.has(f.get('client_id') ?? '')) return { status: 400, body: { error: 'invalid_grant' } };
        this.refreshTokens.delete(rt); // rotation
        return { status: 200, body: { ...this.issue(), token_type: 'Bearer', expires_in: this.expiresIn } };
      }
      return { status: 400, body: { error: 'unsupported_grant_type' } };
    }
    // ── Action API ──
    if (!r.path.startsWith('/v1/actions')) return err(404, 'not_found', 'no such route');
    const bearer = /^Bearer (.+)$/.exec(r.headers.authorization ?? '')?.[1];
    if (!bearer || !this.accessTokens.has(bearer)) return err(401, 'invalid_token', 'The access token is missing, expired or revoked.', {}, { 'www-authenticate': 'Bearer error="invalid_token"' });
    if (r.path === '/v1/actions' && r.method === 'GET') {
      if (r.headers['if-none-match'] === this.etag) return { status: 304, headers: { etag: this.etag } };
      return { status: 200, headers: { etag: this.etag }, body: { store_id: r.query.get('store_id'), count: this.actions.length, actions: this.actions } };
    }
    const name = decodeURIComponent(r.path.slice('/v1/actions/'.length));
    const action = this.actions.find((a) => a.name === name);
    if (!action) return err(404, 'no_such_action', `There is no action named ${name}.`);
    if (r.method === 'GET') return { status: 200, body: { action: name, data: this.help[name] ?? { does: action.summary } } };
    if (r.method === 'POST') return { status: 200, body: { action: name, data: { ran: name, params: r.json?.params, store_id: r.json?.store_id ?? null } } };
    return err(405, 'method_not_allowed', 'no');
  }
}
