const $ = (id) => document.getElementById(id);
const gbp = (n) => (n === null ? '–' : '£' + Number(n).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: n < 10 ? 4 : 2 }));
const words = (id) => id.charAt(0) + id.slice(1).toLowerCase().replace('_', ' ');
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
let state = null;
let editingUser = null;
let toastTimer;

function toast(message) {
  $('toast').textContent = message;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 6000);
}

async function call(method, path, body) {
  let res;
  try {
    res = await fetch('api' + path, {
      method,
      headers: { 'X-Admin-Request': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
  } catch (_) {
    throw new Error('Could not reach the server. Check Tailscale is connected.');
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/login') showLogin();
  if (!res.ok) throw new Error(data.error || 'The request failed.');
  return data.result;
}

function showLogin() {
  state = null;
  $('app').hidden = true;
  $('login').hidden = false;
  $('password').focus();
}

// Run one change with its button disabled, then reload what the server has.
async function act(button, message, work) {
  if (button) button.disabled = true;
  try {
    const result = await work();
    toast(typeof message === 'function' ? message(result) : message);
    await load(true);
    return true;
  } catch (err) {
    toast(err.message);
    return false;
  } finally {
    if (button) button.disabled = false;
  }
}

function confirmReset(title, text, ok) {
  $('confirm-title').textContent = title;
  $('confirm-text').textContent = text;
  $('confirm-ok').textContent = ok;
  $('confirm-word').value = '';
  $('confirm-ok').disabled = true;
  $('confirm').returnValue = '';
  $('confirm').showModal();
  $('confirm-word').focus();
  return new Promise((resolve) => {
    $('confirm').addEventListener('close', () => resolve($('confirm').returnValue === 'ok'), { once: true });
  });
}
$('confirm-word').addEventListener('input', () => { $('confirm-ok').disabled = $('confirm-word').value.trim() !== 'RESET'; });
$('confirm-word').addEventListener('keydown', (e) => { if (e.key === 'Enter' && $('confirm-ok').disabled) e.preventDefault(); });

// --- rendering ---------------------------------------------------------------

function priceForm(coin, field, label) {
  const input = el('input', { type: 'number', step: 'any', min: '0.0001', required: true, ariaLabel: `${label} for ${coin.symbol}` });
  const button = el('button', { textContent: 'Set', ariaLabel: `Set ${label} for ${coin.symbol}` });
  const form = el('form', {}, input, button);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    act(button, `${coin.symbol} ${label} set.`, () => call('PATCH', `/coins/${coin.coinId}`, { [field]: Number(input.value) }))
      .then((ok) => { if (ok) input.value = ''; });
  });
  return form;
}

const coinRows = new Map();
function renderCoins(resetRoles) {
  const ids = new Set(state.coins.map((c) => c.coinId));
  for (const [id, row] of coinRows) if (!ids.has(id)) { row.tr.remove(); coinRows.delete(id); }
  for (const coin of state.coins) {
    let row = coinRows.get(coin.coinId);
    if (!row) {
      // Rows persist across refreshes so half-typed prices are not lost.
      row = {
        price: el('td', { className: 'num' }), base: el('td', { className: 'num' }), events: el('td', { className: 'num' }),
        now: el('span'),
        role: el('select', { ariaLabel: `Role for ${coin.symbol}` },
          new Option('No role set', ''), new Option('Golden', 'GOLDEN'), new Option('Demon', 'DEMON'))
      };
      row.role.addEventListener('change', () => { $('save-roles').disabled = false; });
      row.tr = el('tr', {}, el('td', {}, el('strong', { textContent: coin.symbol }), ` ${coin.name}`), row.price, row.base, row.events,
        el('td', {}, row.role, ' ', row.now), el('td', {}, priceForm(coin, 'price', 'price')), el('td', {}, priceForm(coin, 'basePrice', 'base price')));
      row.role.value = coin.manualRole ? coin.manualRole.role : '';
      coinRows.set(coin.coinId, row);
      $('coins').append(row.tr);
    }
    row.price.textContent = gbp(coin.price);
    row.base.textContent = gbp(coin.basePrice);
    row.events.textContent = coin.events;
    row.now.className = coin.role || '';
    row.now.textContent = coin.role && !coin.manualRole ? `${words(coin.role)} (Director)` : '';
    if (resetRoles) row.role.value = coin.manualRole ? coin.manualRole.role : '';
  }
  if (resetRoles) $('save-roles').disabled = true;
  $('dead').textContent = `${state.coins.length} coins are live. ${state.counts.dead} have died and cannot be changed.`;
}

function renderUsers() {
  const query = $('search').value.trim().toLowerCase();
  $('users').replaceChildren(...state.users
    .filter((u) => !query || `${u.username} ${u.email}`.toLowerCase().includes(query))
    .map((u) => {
      const edit = el('button', { textContent: 'Edit', ariaLabel: `Edit ${u.username}` });
      edit.addEventListener('click', () => openUser(u));
      return el('tr', {},
        el('td', {}, el('strong', { textContent: u.username }), u.isBot ? '' : ` ${u.email}`),
        el('td', { className: 'num', textContent: gbp(u.cash) }),
        el('td', { className: 'num', textContent: gbp(u.holdings) }),
        el('td', { className: 'num', textContent: gbp(u.debt) }),
        el('td', { className: u.disabled ? 'blocked' : '', textContent: u.disabled ? 'Blocked' : u.isBot ? 'Bot' : u.cash === null ? 'Not started' : 'Active' }),
        el('td', {}, edit));
    }));
}

function options(select, entries, value) {
  if (!entries.some(([v]) => v === String(value))) entries.push([String(value), String(value)]);
  select.replaceChildren(...entries.map(([v, text]) => new Option(text, v)));
  select.value = String(value);
}

function renderControls() {
  const s = state.settings;
  options($('speed'), [0.1, 0.25, 0.5, 1, 2, 3, 5, 10, 20].map((n) => [String(n), n === 1 ? 'Normal (1×)' : `${n}×`]), s.speed);
  options($('tick'), [10, 15, 30, 60, 120, 300, 600].map((n) => [String(n * 1000), n < 60 ? `${n} seconds` : `${n / 60} minute${n === 60 ? '' : 's'}`]), s.tickIntervalMs ?? 30000);
  options($('max-events'), [['null', 'Default (up to 4)'], ['0', 'No events'], ...Array.from({ length: 12 }, (_, i) => [String(i + 1), String(i + 1)])], s.maxEventsPerCoin);
  options($('base-events'), Array.from({ length: 6 }, (_, i) => [String(i + 1), String(i + 1)]), s.baseEventsPerSide);
  $('deaths').checked = s.deathsEnabled;
  $('autoRoles').checked = s.autoRoles;
  const o = state.directorOverride;
  $('mode').value = o ? o.mode : '';
  if (o) $('mode-intensity').value = Math.round(o.intensity * 100);
  $('climate').value = state.climate && state.climate.forced ? state.climate.regime : '';
  if (state.climate && state.climate.forced) $('climate-intensity').value = Math.round(state.climate.intensity * 100);
  for (const range of document.querySelectorAll('input[type=range]')) range.nextElementSibling.textContent = `${range.value}%`;
}

function renderLive() {
  const s = state.settings;
  $('status').textContent = s.paused ? 'Market paused' : `Market running at ${s.speed}× speed`;
  $('pause').textContent = s.paused ? 'Resume market' : 'Pause market';
  const o = state.directorOverride;
  const d = state.director;
  $('director-now').textContent = o
    ? `You are holding the Director in ${words(o.mode)}${o.untilMs ? ` until ${new Date(o.untilMs).toLocaleString('en-GB')}` : ''}.`
    : d ? `The Director is automatic, currently in ${words(d.mode)}${d.mode === 'NORMAL' ? '' : ` at ${Math.round(d.intensity * 100)}%`}.` : 'The Director starts at the next price update.';
  const c = state.climate;
  $('climate-now').textContent = c ? `Climate: ${words(c.regime)} at ${Math.round(c.intensity * 100)}%${c.forced ? ', set by you' : ', automatic'}.` : '';
  $('history-now').textContent = `${state.counts.priceHistory.toLocaleString('en-GB')} price points and ${state.counts.marketHistory.toLocaleString('en-GB')} market points are stored.`;
  $('audit').replaceChildren(...(state.audit.length ? state.audit.map((a) => el('li', {},
    el('strong', { textContent: a.action }), ` ${new Date(a.created_at).toLocaleString('en-GB')} `,
    el('small', { textContent: JSON.stringify(a.details).slice(0, 300) }))) : [el('li', { textContent: 'No changes yet.' })]));
}

async function load(resetForms) {
  const first = state === null;
  const response = await fetch('api/state').catch(() => null);
  if (response && response.status === 401) return showLogin();
  if (!response || !response.ok) {
    $('status').textContent = 'Not updating: the server cannot be reached.';
    return;
  }
  state = await response.json();
  $('login').hidden = true;
  $('app').hidden = false;
  renderCoins(first || resetForms);
  renderLive();
  renderUsers();
  if (first || resetForms) renderControls();
}

// --- actions -----------------------------------------------------------------

$('login').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await call('POST', '/login', { password: $('password').value });
    $('password').value = '';
    $('toast').hidden = true;
    await load(true);
  } catch (err) { toast(err.message); }
});
$('logout').addEventListener('click', () => call('POST', '/logout').then(showLogin, (err) => toast(err.message)));
$('pause').addEventListener('click', (e) => act(e.target, state.settings.paused ? 'Market resumed.' : 'Market paused.',
  () => call('PATCH', '/settings', { paused: !state.settings.paused })));

$('settings-form').addEventListener('submit', (e) => {
  e.preventDefault();
  act(e.submitter, 'Saved. It applies from the next price update.', () => call('PATCH', '/settings', {
    speed: Number($('speed').value),
    tickIntervalMs: Number($('tick').value),
    maxEventsPerCoin: $('max-events').value === 'null' ? null : Number($('max-events').value),
    baseEventsPerSide: Number($('base-events').value),
    deathsEnabled: $('deaths').checked
  }));
});
$('director-form').addEventListener('submit', (e) => {
  e.preventDefault();
  act(e.submitter, 'Director updated. It applies from the next price update.', () => call('POST', '/director/mode', {
    mode: $('mode').value || null,
    intensity: Number($('mode-intensity').value) / 100,
    minutes: $('mode-minutes').value ? Number($('mode-minutes').value) : null
  }));
});
$('climate-form').addEventListener('submit', (e) => {
  e.preventDefault();
  act(e.submitter, 'Climate updated.', () => call('POST', '/director/climate', {
    regime: $('climate').value || null, intensity: Number($('climate-intensity').value) / 100
  }));
});
for (const range of document.querySelectorAll('input[type=range]')) {
  range.addEventListener('input', () => { range.nextElementSibling.textContent = `${range.value}%`; });
}

$('save-roles').addEventListener('click', (e) => act(e.target, 'Roles saved. They apply from the next price update.', () => call('PUT', '/roles', {
  roles: state.coins.map((c) => ({ coinId: c.coinId, role: coinRows.get(c.coinId).role.value })).filter((r) => r.role)
})));
$('autoRoles').addEventListener('change', (e) => act(e.target, 'Saved.', () => call('PATCH', '/settings', { autoRoles: e.target.checked })));

const range = () => ({ min: Number($('rand-min').value), max: Number($('rand-max').value) });
$('reset-base').addEventListener('click', async (e) => {
  if (await confirmReset('Reset all prices to base?', `This changes the price of ${state.coins.length} live coins, and so what every player's holdings are worth.`, 'Reset prices')) {
    act(e.target, 'All live coins are back at their base price.', () => call('POST', '/coins/reprice', { mode: 'base' }));
  }
});
$('randomise').addEventListener('click', async (e) => {
  const r = range();
  if (await confirmReset('Set random prices?', `Each of the ${state.coins.length} live coins gets a random price from ${gbp(r.min)} to ${gbp(r.max)}.${$('rand-base').checked ? ' Their base prices change too.' : ''}`, 'Set random prices')) {
    act(e.target, 'Random prices set.', () => call('POST', '/coins/reprice', { mode: 'random', ...r, setAsBase: $('rand-base').checked }));
  }
});

async function clear(button, which, count, name) {
  if (await confirmReset(`Clear ${name}?`, `This permanently deletes ${count.toLocaleString('en-GB')} stored points. Player charts start again from now.`, 'Clear history')) {
    act(button, 'History cleared.', () => call('POST', '/history/clear', { [which]: true }));
  }
}
$('clear-price').addEventListener('click', (e) => clear(e.target, 'price', state.counts.priceHistory, 'price history'));
$('clear-market').addEventListener('click', (e) => clear(e.target, 'market', state.counts.marketHistory, 'market history'));

async function resetAccounts(button, who, count) {
  if (await confirmReset(`Reset all ${who}?`, `${count} accounts go back to £10,000 cash. Their coins, debts and trade history are permanently deleted.`, `Reset ${who}`)) {
    act(button, (r) => `${r.accounts} accounts reset.`, () => call('POST', '/accounts/reset', { who }));
  }
}
const started = (bot) => state.users.filter((u) => u.isBot === bot && u.cash !== null).length;
$('reset-players').addEventListener('click', (e) => resetAccounts(e.target, 'players', started(false)));
$('reset-bots').addEventListener('click', (e) => resetAccounts(e.target, 'bots', started(true)));

$('reset-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const button = e.submitter;
  const losses = ['all coin events and Director history'];
  if ($('reset-ph').checked) losses.push('all price history');
  if ($('reset-mh').checked) losses.push('all market history');
  if ($('reset-pl').checked) losses.push(`${started(false)} player accounts' coins and trades`);
  if ($('reset-bo').checked) losses.push(`${started(true)} bot accounts' coins and trades`);
  if (await confirmReset('Reset the market?', `This permanently deletes ${losses.join(', ')}, and reprices ${state.coins.length} live coins.`, 'Reset market')) {
    act(button, 'Market reset.', () => call('POST', '/market/reset', {
      prices: $('reset-prices').value,
      ...($('reset-prices').value === 'random' ? { ...range(), setAsBase: $('rand-base').checked } : {}),
      clearPriceHistory: $('reset-ph').checked, clearMarketHistory: $('reset-mh').checked,
      resetPlayers: $('reset-pl').checked, resetBots: $('reset-bo').checked
    }));
  }
});

$('search').addEventListener('input', renderUsers);
function openUser(user) {
  editingUser = user;
  $('user-title').textContent = user.username;
  for (const node of document.querySelectorAll('.human')) node.hidden = user.isBot;
  $('u-name').value = user.username;
  $('u-email').value = user.email;
  $('u-password').value = '';
  $('u-cash').value = user.cash === null ? '' : user.cash;
  $('u-disabled').checked = user.disabled;
  $('u-reset').disabled = user.cash === null;
  $('user-dialog').showModal();
}
$('u-cancel').addEventListener('click', () => $('user-dialog').close());
$('user-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const u = editingUser;
  const patch = {};
  if (!u.isBot) {
    if ($('u-name').value !== u.username) patch.username = $('u-name').value;
    if ($('u-email').value !== u.email) patch.email = $('u-email').value;
    if ($('u-password').value) patch.password = $('u-password').value;
    if ($('u-disabled').checked !== u.disabled) patch.disabled = $('u-disabled').checked;
  }
  if ($('u-cash').value !== '' && Number($('u-cash').value) !== u.cash) patch.cash = Number($('u-cash').value);
  if (Object.keys(patch).length === 0 || await act(e.submitter, 'Saved.', () => call('PATCH', `/users/${u.userId}`, patch))) $('user-dialog').close();
});
$('u-reset').addEventListener('click', async (e) => {
  const u = editingUser;
  if (await confirmReset(`Reset ${u.username}?`, 'The account goes back to £10,000 cash. Its coins, debts and trade history are permanently deleted.', 'Reset account')
    && await act(e.target, 'Account reset.', () => call('POST', `/users/${u.userId}/reset`, {}))) $('user-dialog').close();
});
$('u-delete').addEventListener('click', async (e) => {
  const u = editingUser;
  if (await confirmReset(`Delete ${u.username}?`, 'The player and their account are permanently deleted. If they have old round results, their name and email are erased instead.', 'Delete player')
    && await act(e.target, (r) => (r.outcome === 'deleted' ? 'Player deleted.' : 'Player erased; their old round results remain without a name.'), () => call('DELETE', `/users/${u.userId}`))) $('user-dialog').close();
});

load(true);
setInterval(() => { if (state !== null && !document.hidden) load(false); }, 10000);
