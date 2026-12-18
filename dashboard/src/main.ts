import { api, ApiError, getToken, setToken } from './api';
import { fmtDate, fmtNum, h, mount } from './dom';
import { current, defaultCode, languages, loadLanguages, setLanguage, t } from './i18n';

const root = document.getElementById('app')!;
const VIEWS = ['overview', 'users', 'conversations', 'ai', 'languages', 'storage', 'platforms'] as const;
type View = (typeof VIEWS)[number];

let view: View = (VIEWS as readonly string[]).includes(location.hash.slice(1)) ? (location.hash.slice(1) as View) : 'overview';
let liveSocket: WebSocket | null = null;

const errorBox = (e: unknown) => h('p', { class: 'error' }, t('dash.common.error', { message: (e as Error).message }));
const notice = (msg: string) => h('p', { class: 'notice' }, msg);
const field = (label: string, input: HTMLElement, hint?: string) => h('label', { class: 'field' }, h('span', {}, label), input, hint ? h('small', {}, hint) : null);

function languageSwitcher(): HTMLElement {
  return h(
    'label',
    { class: 'lang-switch' },
    h('span', { class: 'sr' }, t('dash.ui_language')),
    h(
      'select',
      {
        'aria-label': t('dash.ui_language'),
        onchange: async (e: Event) => {
          await setLanguage((e.target as HTMLSelectElement).value);
          render();
        },
      },
      languages.map((l) => h('option', { value: l.code, selected: l.code === current }, l.nativeName)),
    ),
  );
}

// --------------------------------------------------------------------------
function renderLogin(error = false) {
  const input = h('input', { type: 'password', autocomplete: 'current-password', required: true }) as HTMLInputElement;
  mount(
    root,
    h(
      'main',
      { class: 'login' },
      h('div', { class: 'login-top' }, languageSwitcher()),
      h('h1', {}, t('dash.title')),
      h(
        'form',
        {
          onsubmit: async (e: Event) => {
            e.preventDefault();
            setToken(input.value.trim());
            try {
              await api('/session');
              render();
            } catch {
              setToken('');
              renderLogin(true);
            }
          },
        },
        field(t('dash.login.token'), input),
        error ? h('p', { class: 'error' }, t('dash.login.error')) : null,
        h('button', { type: 'submit', class: 'primary' }, t('dash.login.submit')),
      ),
    ),
  );
  input.focus();
}

function shell(content: HTMLElement) {
  mount(
    root,
    h(
      'div',
      { class: 'layout' },
      h(
        'nav',
        {},
        h('div', { class: 'brand' }, t('dash.title')),
        VIEWS.map((v) =>
          h('a', { href: `#${v}`, class: v === view ? 'active' : '', onclick: () => go(v) }, t(`dash.nav.${v}`)),
        ),
        h('div', { class: 'spacer' }),
        languageSwitcher(),
        h('button', { class: 'link', onclick: () => (setToken(''), renderLogin()) }, t('dash.logout')),
      ),
      h('main', {}, content),
    ),
  );
}

function go(v: View) {
  view = v;
  render();
}

async function render() {
  liveSocket?.close();
  liveSocket = null;
  if (!getToken()) return renderLogin();
  const content = h('section', {}, h('p', { class: 'muted' }, t('dash.common.loading')));
  shell(content);
  try {
    const renderers: Record<View, (el: HTMLElement) => Promise<void>> = {
      overview: viewOverview,
      users: viewUsers,
      conversations: viewConversations,
      ai: viewAi,
      languages: viewLanguages,
      storage: viewStorage,
      platforms: viewPlatforms,
    };
    await renderers[view](content);
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      setToken('');
      return renderLogin(true);
    }
    mount(content, errorBox(e));
  }
}

/** CSP-safe: style set through CSSOM, not an inline style attribute. */
function barFill(ratio: number): HTMLElement {
  const el = h('div', { class: 'fill' });
  el.style.height = `${Math.round(ratio * 100)}%`;
  return el;
}

// --------------------------------------------------------------------------
async function viewOverview(el: HTMLElement) {
  const s = await api<{ users: number; messages: number; requestsToday: number; tokensToday: number; days: { day: string; requests: number }[]; byPlatform: { platform: string; users: number }[] }>('/stats');
  const max = Math.max(1, ...s.days.map((d) => d.requests));
  mount(
    el,
    h('h1', {}, t('dash.nav.overview')),
    h(
      'div',
      { class: 'cards' },
      [
        ['dash.overview.users', s.users],
        ['dash.overview.messages', s.messages],
        ['dash.overview.requests_today', s.requestsToday],
        ['dash.overview.tokens_today', s.tokensToday],
      ].map(([k, v]) => h('div', { class: 'card' }, h('div', { class: 'big' }, fmtNum(Number(v), current)), h('div', { class: 'muted' }, t(String(k))))),
    ),
    h('h2', {}, t('dash.overview.last_days', { days: 14 })),
    h(
      'div',
      { class: 'bars' },
      s.days.map((d) =>
        h('div', { class: 'bar', title: `${d.day}: ${d.requests}` }, barFill(d.requests / max), h('span', {}, d.day.slice(5))),
      ),
    ),
    h('h2', {}, t('dash.overview.by_platform')),
    h('table', {}, h('tbody', {}, s.byPlatform.map((p) => h('tr', {}, h('td', {}, p.platform), h('td', { class: 'num' }, fmtNum(p.users, current)))))),
  );
}

// --------------------------------------------------------------------------
interface UserRow {
  id: string;
  display_name: string | null;
  platforms: string | null;
  role: string;
  language: string | null;
  daily_request_quota: number | null;
  daily_token_quota: number | null;
  blocked: number;
  created_at: number;
}

async function viewUsers(el: HTMLElement, q = '') {
  const { users } = await api<{ users: UserRow[] }>(`/users?q=${encodeURIComponent(q)}`);
  const search = h('input', { type: 'search', placeholder: t('dash.common.search'), value: q }) as HTMLInputElement;
  search.addEventListener('change', () => viewUsers(el, search.value));
  mount(
    el,
    h('h1', {}, t('dash.nav.users')),
    search,
    users.length
      ? h(
          'table',
          {},
          h('thead', {}, h('tr', {}, ['dash.users.name', 'dash.users.platforms', 'dash.users.role', 'dash.users.language', 'dash.users.created'].map((k) => h('th', {}, t(k))))),
          h(
            'tbody',
            {},
            users.map((u) =>
              h(
                'tr',
                { class: 'clickable', onclick: () => viewUser(el, u.id) },
                h('td', {}, u.display_name || u.id, u.blocked ? h('span', { class: 'badge danger' }, t('dash.users.blocked')) : null),
                h('td', {}, u.platforms ?? ''),
                h('td', {}, u.role),
                h('td', {}, u.language ?? t('dash.users.language_auto')),
                h('td', {}, fmtDate(u.created_at, current)),
              ),
            ),
          ),
        )
      : notice(t('dash.users.empty')),
  );
}

async function viewUser(el: HTMLElement, id: string) {
  const d = await api<{ user: UserRow; identities: { platform: string; platform_id: string }[]; usage: { requests: number; tokens: number } }>(`/users/${encodeURIComponent(id)}`);
  const u = d.user;
  const role = h('select', {}, ['admin', 'user', 'guest'].map((r) => h('option', { value: r, selected: r === u.role }, r))) as HTMLSelectElement;
  const lang = h('select', {}, h('option', { value: '' }, t('dash.users.language_auto')), languages.map((l) => h('option', { value: l.code, selected: l.code === u.language }, l.nativeName))) as HTMLSelectElement;
  const rq = h('input', { type: 'number', min: 0, value: u.daily_request_quota ?? '' }) as HTMLInputElement;
  const tq = h('input', { type: 'number', min: 0, value: u.daily_token_quota ?? '' }) as HTMLInputElement;
  const blocked = h('input', { type: 'checkbox', checked: !!u.blocked }) as HTMLInputElement;
  const status = h('div', {});
  mount(
    el,
    h('button', { class: 'link', onclick: () => viewUsers(el) }, '← ', t('dash.common.back')),
    h('h1', {}, u.display_name || u.id),
    h('p', { class: 'muted' }, d.identities.map((i) => `${i.platform}:${i.platform_id}`).join(' · ')),
    h('p', {}, `${t('dash.users.usage_today')}: ${fmtNum(d.usage.requests, current)} / ${fmtNum(d.usage.tokens, current)} tokens`),
    h(
      'form',
      {
        class: 'grid',
        onsubmit: async (e: Event) => {
          e.preventDefault();
          try {
            await api(`/users/${encodeURIComponent(id)}`, {
              method: 'PATCH',
              json: { role: role.value, language: lang.value || null, daily_request_quota: rq.value, daily_token_quota: tq.value, blocked: blocked.checked },
            });
            mount(status, notice(t('dash.common.saved')));
          } catch (err) {
            mount(status, errorBox(err));
          }
        },
      },
      field(t('dash.users.role'), role),
      field(t('dash.users.language'), lang),
      field(t('dash.users.quota_requests'), rq, t('dash.users.quota_hint')),
      field(t('dash.users.quota_tokens'), tq, t('dash.users.quota_hint')),
      h('label', { class: 'check' }, blocked, t('dash.users.blocked')),
      h('div', {}, h('button', { type: 'submit', class: 'primary' }, t('dash.common.save'))),
    ),
    status,
    h(
      'div',
      { class: 'row' },
      h(
        'button',
        {
          onclick: async () => {
            const data = await api(`/users/${encodeURIComponent(id)}/export`);
            const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })), download: `user-${id}.json` });
            a.click();
          },
        },
        t('dash.users.export'),
      ),
      h(
        'button',
        {
          class: 'danger',
          onclick: async () => {
            if (!confirm(t('dash.users.confirm_delete'))) return;
            await api(`/users/${encodeURIComponent(id)}`, { method: 'DELETE' });
            await viewUsers(el);
          },
        },
        t('dash.users.delete'),
      ),
    ),
  );
}

// --------------------------------------------------------------------------
interface Chat {
  chat_key: string;
  user_id: string;
  platform: string;
  messages: number;
  last_at: number;
  display_name: string | null;
}
interface Msg {
  id: string;
  role: string;
  content: string;
  created_at: number;
  user_id?: string;
}

async function viewConversations(el: HTMLElement) {
  const { chats } = await api<{ chats: Chat[] }>('/conversations');
  mount(
    el,
    h('h1', {}, t('dash.nav.conversations')),
    chats.length
      ? h(
          'table',
          {},
          h('thead', {}, h('tr', {}, ['dash.conv.chat', 'dash.conv.user', 'dash.conv.messages', 'dash.conv.last'].map((k) => h('th', {}, t(k))))),
          h(
            'tbody',
            {},
            chats.map((c) =>
              h(
                'tr',
                { class: 'clickable', onclick: () => viewChat(el, c) },
                h('td', {}, c.chat_key),
                h('td', {}, c.display_name ?? c.user_id),
                h('td', { class: 'num' }, fmtNum(c.messages, current)),
                h('td', {}, fmtDate(c.last_at, current)),
              ),
            ),
          ),
        )
      : notice(t('dash.conv.empty')),
  );
}

async function viewChat(el: HTMLElement, chat: Chat) {
  const { messages } = await api<{ messages: Msg[] }>(`/conversations/messages?chat_key=${encodeURIComponent(chat.chat_key)}&user_id=${encodeURIComponent(chat.user_id)}`);
  const list = h('div', { class: 'messages' });
  const add = (m: Msg) => list.appendChild(h('div', { class: `msg ${m.role}` }, h('div', { class: 'meta' }, `${m.role} · ${fmtDate(m.created_at, current)}`), h('div', { class: 'body' }, m.content)));
  messages.forEach(add);
  const liveBadge = h('span', { class: 'badge', hidden: true }, '● ', t('dash.conv.live'));
  mount(el, h('button', { class: 'link', onclick: () => viewConversations(el) }, '← ', t('dash.common.back')), h('h1', {}, chat.chat_key, ' ', liveBadge), list);
  try {
    const { ticket } = await api<{ ticket: string }>('/live-ticket', { method: 'POST', json: { chat_key: chat.chat_key } });
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    liveSocket = new WebSocket(`${proto}://${location.host}/api/live?ticket=${encodeURIComponent(ticket)}`);
    liveSocket.onopen = () => liveBadge.removeAttribute('hidden');
    liveSocket.onclose = () => liveBadge.setAttribute('hidden', '');
    liveSocket.onmessage = (ev) => {
      const data = JSON.parse(String(ev.data)) as { type: string; message: Msg };
      if (data.type === 'message' && data.message.user_id === chat.user_id) add(data.message);
    };
  } catch {
    /* live view is optional (Durable Objects not bound) */
  }
}

// --------------------------------------------------------------------------
async function viewAi(el: HTMLElement) {
  const c = await api<{
    ai: { provider: string; model: string; baseUrl: string; historyWindow: number; maxToolIterations: number; enabledTools: string[]; extraPrompt: string; webSearchProvider: string; memoryEnabled: boolean; apiKeySet: boolean };
    providers: string[];
    tools: string[];
    searchProviders: string[];
  }>('/config');
  const provider = h('select', {}, c.providers.map((p) => h('option', { value: p, selected: p === c.ai.provider }, p))) as HTMLSelectElement;
  const model = h('input', { value: c.ai.model }) as HTMLInputElement;
  const baseUrl = h('input', { value: c.ai.baseUrl, type: 'url', placeholder: 'https://…/v1' }) as HTMLInputElement;
  const apiKey = h('input', { type: 'password', autocomplete: 'off' }) as HTMLInputElement;
  const windowIn = h('input', { type: 'number', min: 0, max: 200, value: c.ai.historyWindow }) as HTMLInputElement;
  const iters = h('input', { type: 'number', min: 0, max: 20, value: c.ai.maxToolIterations }) as HTMLInputElement;
  const search = h('select', {}, c.searchProviders.map((p) => h('option', { value: p, selected: p === c.ai.webSearchProvider }, p))) as HTMLSelectElement;
  const memory = h('input', { type: 'checkbox', checked: c.ai.memoryEnabled }) as HTMLInputElement;
  const extra = h('textarea', { rows: 4 }, c.ai.extraPrompt) as HTMLTextAreaElement;
  const toolBoxes = c.tools.map((name) => ({ name, box: h('input', { type: 'checkbox', checked: c.ai.enabledTools.includes(name) }) as HTMLInputElement }));
  const status = h('div', {});
  mount(
    el,
    h('h1', {}, t('dash.nav.ai')),
    h(
      'form',
      {
        class: 'grid',
        onsubmit: async (e: Event) => {
          e.preventDefault();
          try {
            await api('/config', {
              method: 'PUT',
              json: {
                ai: {
                  provider: provider.value,
                  model: model.value,
                  baseUrl: baseUrl.value,
                  apiKey: apiKey.value || undefined,
                  historyWindow: windowIn.value,
                  maxToolIterations: iters.value,
                  webSearchProvider: search.value,
                  memoryEnabled: memory.checked,
                  extraPrompt: extra.value,
                  enabledTools: toolBoxes.filter((x) => x.box.checked).map((x) => x.name),
                },
              },
            });
            mount(status, notice(t('dash.common.saved')));
          } catch (err) {
            mount(status, errorBox(err));
          }
        },
      },
      field(t('dash.ai.provider'), provider),
      field(t('dash.ai.model'), model),
      field(t('dash.ai.base_url'), baseUrl),
      field(t('dash.ai.api_key'), apiKey, t(c.ai.apiKeySet ? 'dash.ai.api_key_set' : 'dash.ai.api_key_unset')),
      field(t('dash.ai.history_window'), windowIn),
      field(t('dash.ai.max_tools'), iters),
      field(t('dash.ai.web_search'), search),
      h('label', { class: 'check' }, memory, t('dash.ai.memory')),
      h('fieldset', {}, h('legend', {}, t('dash.ai.tools')), toolBoxes.map((x) => h('label', { class: 'check' }, x.box, x.name))),
      field(t('dash.ai.extra_prompt'), extra),
      h('div', {}, h('button', { type: 'submit', class: 'primary' }, t('dash.common.save'))),
    ),
    status,
  );
}

// --------------------------------------------------------------------------
async function viewLanguages(el: HTMLElement) {
  await loadLanguagesKeepingCurrent();
  const upload = h('input', { type: 'file', accept: 'application/json,.json' }) as HTMLInputElement;
  const status = h('div', {});
  upload.addEventListener('change', async () => {
    const file = upload.files?.[0];
    if (!file) return;
    try {
      const pack = JSON.parse(await file.text());
      const code = pack?.$meta?.code;
      if (typeof code !== 'string') throw new Error('$meta.code is missing');
      await api(`/languages/${encodeURIComponent(code)}`, { method: 'PUT', json: pack });
      await viewLanguages(el);
    } catch (err) {
      mount(status, h('p', { class: 'error' }, t('dash.lang.invalid', { message: (err as Error).message })));
    }
  });
  mount(
    el,
    h('h1', {}, t('dash.nav.languages')),
    h(
      'table',
      {},
      h('thead', {}, h('tr', {}, ['dash.lang.code', 'dash.lang.native', 'dash.lang.name', 'dash.lang.source', 'dash.lang.completeness', ''].map((k) => h('th', {}, k ? t(k) : '')))),
      h(
        'tbody',
        {},
        languages.map((l) =>
          h(
            'tr',
            {},
            h('td', {}, l.code, l.isDefault ? h('span', { class: 'badge' }, t('dash.lang.default')) : null),
            h('td', { dir: l.dir ?? 'ltr' }, l.nativeName),
            h('td', {}, l.name),
            h('td', {}, l.sources.map((s) => t(`dash.lang.source.${s}`)).join(' + ')),
            h('td', { class: 'num' }, `${l.completeness}%`),
            h('td', {}, h('button', { class: 'link', onclick: () => editLanguage(el, l.code) }, t('dash.lang.edit'))),
          ),
        ),
      ),
    ),
    h('div', { class: 'row' }, field(t('dash.lang.upload'), upload), h('button', { onclick: () => editLanguage(el, null) }, t('dash.lang.add'))),
    status,
  );
}

async function loadLanguagesKeepingCurrent() {
  const keep = current;
  await loadLanguages();
  if (keep && keep !== current && languages.some((l) => l.code === keep)) await setLanguage(keep);
}

async function editLanguage(el: HTMLElement, code: string | null) {
  let pack: unknown;
  let missing: string[] = [];
  let hasOverride = false;
  if (code) {
    const d = await api<{ meta: unknown; messages: Record<string, string>; override: unknown; missing: string[] }>(`/languages/${encodeURIComponent(code)}`);
    const o = d.override as { meta: unknown; messages: unknown } | null;
    pack = o ? { $meta: o.meta, messages: o.messages } : { $meta: d.meta, messages: d.messages };
    missing = d.missing;
    hasOverride = !!d.override;
  } else {
    const d = await api<{ defaultMessages: Record<string, string> }>(`/languages/${encodeURIComponent(defaultCode)}`);
    pack = { $meta: { code: '', name: '', nativeName: '', dir: 'ltr' }, messages: d.defaultMessages };
  }
  const editor = h('textarea', { class: 'code', rows: 28, spellcheck: false }, JSON.stringify(pack, null, 2)) as HTMLTextAreaElement;
  const status = h('div', {});
  mount(
    el,
    h('button', { class: 'link', onclick: () => viewLanguages(el) }, '← ', t('dash.common.back')),
    h('h1', {}, code ?? t('dash.lang.add')),
    h('p', { class: 'muted' }, t('dash.lang.editor_hint')),
    missing.length ? h('details', {}, h('summary', {}, `${t('dash.lang.missing')} (${missing.length})`), h('pre', {}, missing.join('\n'))) : null,
    editor,
    h(
      'div',
      { class: 'row' },
      h(
        'button',
        {
          class: 'primary',
          onclick: async () => {
            try {
              const parsed = JSON.parse(editor.value);
              const c = parsed?.$meta?.code;
              if (typeof c !== 'string' || !c) throw new Error('$meta.code is required');
              await api(`/languages/${encodeURIComponent(c)}`, { method: 'PUT', json: parsed });
              await loadLanguagesKeepingCurrent();
              mount(status, notice(t('dash.common.saved')));
            } catch (err) {
              mount(status, h('p', { class: 'error' }, t('dash.lang.invalid', { message: (err as Error).message })));
            }
          },
        },
        t('dash.common.save'),
      ),
      hasOverride && code
        ? h(
            'button',
            {
              class: 'danger',
              onclick: async () => {
                await api(`/languages/${encodeURIComponent(code)}`, { method: 'DELETE' });
                await viewLanguages(el);
              },
            },
            t('dash.lang.remove_override'),
          )
        : null,
    ),
    status,
  );
}

// --------------------------------------------------------------------------
async function viewStorage(el: HTMLElement) {
  const s = await api<Record<string, string | boolean>>('/storage');
  const status = h('div', {});
  mount(
    el,
    h('h1', {}, t('dash.nav.storage')),
    h(
      'table',
      {},
      h(
        'tbody',
        {},
        [
          ['dash.storage.provider', `${s.active}${s.requested !== s.active ? ` (STORAGE_PROVIDER=${s.requested})` : ''}`],
          ['dash.storage.bucket', s.bucket],
          ['dash.storage.endpoint', s.endpoint],
          ['dash.storage.region', s.region],
        ]
          .filter(([, v]) => v)
          .map(([k, v]) => h('tr', {}, h('th', {}, t(String(k))), h('td', {}, String(v)))),
      ),
    ),
    s.persistent ? null : notice(t('dash.storage.none_note')),
    h('p', { class: 'muted' }, t('dash.storage.hint')),
    s.persistent
      ? h(
          'button',
          {
            onclick: async () => {
              const r = await api<{ ok: boolean; ms?: number; error?: string }>('/storage/test', { method: 'POST' });
              mount(status, r.ok ? notice(t('dash.storage.test_ok', { ms: r.ms })) : h('p', { class: 'error' }, t('dash.storage.test_fail', { message: r.error })));
            },
          },
          t('dash.storage.test'),
        )
      : null,
    status,
  );
}

// --------------------------------------------------------------------------
async function viewPlatforms(el: HTMLElement) {
  const { platforms } = await api<{ platforms: { name: string; configured: boolean; webhookUrl: string }[] }>('/platforms');
  const status = h('div', {});
  mount(
    el,
    h('h1', {}, t('dash.nav.platforms')),
    h(
      'table',
      {},
      h('tbody', {},
        platforms.map((p) =>
          h(
            'tr',
            {},
            h('th', {}, p.name),
            h('td', {}, h('span', { class: `badge ${p.configured ? 'ok' : ''}` }, t(p.configured ? 'dash.platforms.configured' : 'dash.platforms.not_configured'))),
            h('td', {}, h('code', {}, p.webhookUrl)),
            h(
              'td',
              {},
              p.name === 'telegram' && p.configured
                ? h(
                    'button',
                    {
                      onclick: async () => {
                        try {
                          await api('/platforms/telegram/setup', { method: 'POST' });
                          mount(status, notice(t('dash.platforms.setup_ok')));
                        } catch (err) {
                          mount(status, errorBox(err));
                        }
                      },
                    },
                    t('dash.platforms.setup_telegram'),
                  )
                : null,
            ),
          ),
        ),
      ),
    ),
    status,
  );
}

// --------------------------------------------------------------------------
window.addEventListener('hashchange', () => {
  const v = location.hash.slice(1);
  if ((VIEWS as readonly string[]).includes(v) && v !== view) go(v as View);
});

loadLanguages()
  .then(render)
  .catch((e) => mount(root, h('p', { class: 'error' }, String((e as Error).message))));
