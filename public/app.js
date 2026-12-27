/* CargoSpace front end: a small hash-routed single page app with no build step. */
(() => {
  const $app = document.getElementById('app');
  const state = { user: null, provider: null, socket: null, unread: 0, containers: new Map(), activeConvo: null, token: null, notes: 0, moves: 0 };
  // Inside the phone apps, native.js provides this and SERVER is the hosted address. In a browser both are empty.
  const native = window.CargoNative || null;
  const SERVER = window.CARGOSPACE_SERVER || '';

  // ---------- utilities ----------
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const inr = (n) => '₹' + Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  const fmtDate = (d) => (d ? new Date(d.length === 10 ? d + 'T00:00:00' : d.replace(' ', 'T') + 'Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
  const fmtTime = (d) => new Date(d.replace(' ', 'T') + 'Z').toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
  const label = (s) => String(s || '').replace(/_/g, ' ');
  const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date()); // trips run on Indian time

  async function api(path, opts = {}) {
    const headers = opts.body ? { 'Content-Type': 'application/json' } : {};
    if (native) headers['X-Client'] = 'app';
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    let res;
    try {
      res = await fetch(SERVER + path, {
        method: opts.method || (opts.body ? 'POST' : 'GET'),
        headers,
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        credentials: 'same-origin',
      });
    } catch { throw new Error('Cannot reach CargoSpace. Check your internet connection and try again.'); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    if (native && data.token) await setToken(data.token);
    return data;
  }

  async function setToken(token) {
    state.token = token || null;
    await native?.saveToken(state.token);
  }

  function toast(msg, ms = 3200) {
    document.querySelectorAll('.toast').forEach((x) => x.remove());
    const t = document.createElement('div');
    t.className = 'toast'; t.setAttribute('role', 'status'); t.textContent = msg; t.onclick = () => t.remove();
    document.body.appendChild(t);
    setTimeout(() => t.remove(), ms);
  }

  function formData(form) {
    const out = {};
    new FormData(form).forEach((v, k) => {
      if (k in out) out[k] = [].concat(out[k], v); else out[k] = v;
    });
    return out;
  }

  function bindForm(form, handler) {
    const err = form.querySelector('.error');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = form.querySelector('button[type=submit]');
      if (err) err.textContent = '';
      if (btn) btn.disabled = true;
      try { await handler(formData(form), form); } catch (ex) { if (err) err.textContent = ex.message; else toast(ex.message); } finally { if (btn) btn.disabled = false; }
    });
  }

  function modal(html) {
    const bg = document.createElement('div');
    bg.className = 'modal-bg';
    bg.innerHTML = `<div class="modal" role="dialog" aria-modal="true">${html}</div>`;
    bg.addEventListener('click', (e) => { if (e.target === bg || e.target.closest('[data-close]')) bg.remove(); });
    document.body.appendChild(bg);
    return bg;
  }

  const callLink = (phone) => (phone ? `<a class="tel" href="tel:${esc(String(phone).replace(/[^\d+]/g, ''))}">${esc(phone)}</a>` : '<span class="muted">No phone given</span>');

  // Legal pages live on the server. In the phone apps they open in the phone's browser.
  const pageLink = (path, text) => `<a href="${esc(SERVER)}${path}" target="_blank" rel="noopener">${text}</a>`;
  const termsBox = () => `<label class="agree"><input type="checkbox" name="accept_terms" value="true" required><span>I am 18 or over and agree to the ${pageLink('/terms', 'terms of use')} and ${pageLink('/privacy', 'privacy policy')}.</span></label>`;

  const go = (hash) => { location.hash = hash; };
  const isMarketUser = () => state.user && (state.user.role !== 'provider' || state.user.provider_status === 'approved');

  // ---------- session & realtime ----------
  async function loadMe() {
    const me = await api('/api/me');
    state.user = me.user; state.provider = me.provider || null;
    if (state.user && !state.socket) connectSocket();
    if (!state.user && state.socket) { state.socket.disconnect(); state.socket = null; }
    if (!state.user && state.token) await setToken(null);
    if (state.user) refreshUnread();
    renderNav();
    if (state.user && !state.user.terms_accepted) askForTerms();
  }

  async function logout() {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* still log out on this device */ }
    await setToken(null);
    state.user = null; state.provider = null; state.unread = 0;
    state.socket?.disconnect(); state.socket = null;
    renderNav();
    go('#/');
  }

  // Accounts created before the terms existed.
  function askForTerms() {
    if (document.getElementById('terms-form')) return;
    const m = modal(`<h2>Please accept our terms</h2><p>You need to do this once before you can book, list space or chat.</p>
      <form id="terms-form" class="stack">${termsBox()}<p class="error"></p><button type="submit">Continue</button></form>`);
    bindForm(m.querySelector('form'), async () => { await api('/api/me/accept-terms', { method: 'POST' }); state.user.terms_accepted = 1; m.remove(); });
  }

  function connectSocket() {
    const s = io(SERVER || undefined, state.token ? { auth: { token: state.token } } : { withCredentials: true });
    state.socket = s;
    const setLive = (on) => document.querySelectorAll('.live').forEach((el) => el.classList.toggle('off', !on));
    s.on('connect', () => setLive(true));
    s.on('disconnect', () => setLive(false));
    s.on('container:update', onContainerUpdate);
    s.on('chat:message', onChatMessage);
    s.on('chat:typing', (d) => {
      if (state.activeConvo === d.conversationId) {
        const el = document.getElementById('typing');
        if (el) { el.textContent = 'typing…'; clearTimeout(el._t); el._t = setTimeout(() => { el.textContent = ''; }, 2000); }
      }
    });
    s.on('container:removed', (d) => onContainerUpdate({ id: d.id }));
    s.on('admin:reports', () => { if (route().name === 'admin') render(); });
    s.on('notification', (n) => { toast(n.body, 5000); state.notes += 1; renderNav(); });
    const showBookings = () => { if (['bookings', 'provider'].includes(route().name) && !document.querySelector('.modal-bg')) render(); };
    s.on('booking:changed', showBookings);
    s.on('booking:cancelled', showBookings);
    s.on('provider:status', async () => { await loadMe(); toast('Your application status changed'); render(); });
    s.on('admin:applications', () => { if (route().name === 'admin') render(); });
  }

  async function refreshUnread() {
    try {
      const { conversations } = await api('/api/conversations');
      state.unread = conversations.reduce((s, c) => s + c.unread, 0);
      state.notes = (await api('/api/notifications')).unread;
      renderNav();
    } catch { /* ignore */ }
  }

  // ---------- nav ----------
  function renderNav() {
    const nav = document.getElementById('nav');
    const who = document.getElementById('who');
    const u = state.user;
    const r = route().name;
    const link = (h, name, text) => `<a href="#/${h}" class="${r === name ? 'active' : ''}">${text}</a>`;
    let links = '';
    if (!u) links = link('login', 'login', 'Log in') + link('register', 'register', 'Register');
    else {
      if (isMarketUser()) links += link('market', 'market', 'Search');
      if (u.role === 'provider' && isMarketUser()) links += link('publish', 'publish', 'Publish');
      if (u.role === 'trader') links += link('bookings', 'bookings', 'My bookings');
      if (u.role === 'provider') links += link('provider', 'provider', state.user.provider_status === 'approved' ? 'My trips' : 'My application');
      if (u.role === 'admin') links += link('admin', 'admin', 'Provider approvals');
      if (u.role !== 'admin' && isMarketUser()) links += link('chat', 'chat', `Messages${state.unread ? `<span class="badge-dot">${state.unread}</span>` : ''}`);
      links += link('account', 'account', 'Account');
    }
    document.body.classList.toggle('signed-in', !!u);
    nav.innerHTML = links;
    who.innerHTML = u ? `<span class="name">${esc(u.name)} · ${esc(u.role)}</span><a href="#/notifications" class="bell" aria-label="Notifications${state.notes ? `, ${state.notes} new` : ''}">🔔${state.notes ? `<span class="badge-dot">${state.notes}</span>` : ''}</a>` : '';
  }

  // ---------- router ----------
  function route() {
    const [name = '', ...rest] = location.hash.replace(/^#\/?/, '').split('?')[0].split('/');
    return { name, args: rest };
  }

  const views = { '': home, login, register, apply, market, trip, user, publish, notifications, bookings, provider, admin, chat, account };

  async function render() {
    const r = route();
    renderNav();
    if (!state.user && !['', 'login', 'register', 'apply'].includes(r.name)) return go('#/login');
    if (state.user && ['', 'login', 'register', 'apply'].includes(r.name)) return go(defaultRoute());
    if (r.name === 'market' && !isMarketUser()) return go('#/provider');
    if (r.name !== 'chat') state.activeConvo = null;
    const view = views[r.name] || home;
    $app.onclick = null;
    try { await view(...r.args); labelCells(); } catch (e) { $app.innerHTML = `<div class="card"><p class="error">${esc(e.message)}</p></div>`; }
  }

  // On phones, table rows become cards. Each cell carries its column name for the stylesheet to show.
  function labelCells() {
    $app.querySelectorAll('table').forEach((t) => {
      const heads = [...t.querySelectorAll('th')].map((h) => h.textContent);
      t.querySelectorAll('tbody tr').forEach((tr) => [...tr.children].forEach((td, i) => { if (heads[i]) td.dataset.label = heads[i]; }));
    });
  }

  function defaultRoute() {
    const u = state.user;
    if (u.role === 'admin') return '#/admin';
    if (u.role === 'provider') return u.provider_status === 'approved' ? '#/market' : '#/provider';
    return '#/market';
  }

  // ---------- public views ----------
  function home() {
    $app.innerHTML = `
      <section class="hero stack">
        <h1>Share the trip. Fill the space.</h1>
        <p>Going the same way with room to spare? Providers post their trips, traders search by route and date and ask for space, then you call each other and settle the price directly.</p>
        <div class="row"><a class="btn" style="background:var(--accent);border-color:var(--accent);color:var(--ink)" href="#/register">I have cargo to send</a><a class="btn secondary" href="#/apply">I have space to offer</a><a href="#/login" style="color:#fff">Log in</a></div>
      </section>
      <div class="choices" style="margin-top:20px">
        <div class="card"><h3>Search like a ride</h3><p class="muted">Pick from, to and date. See trips with their price, free space and ratings, including stops on the way.</p></div>
        <div class="card"><h3>Verified providers</h3><p class="muted">Rail, road, sea and air providers are approved only after an inspection and a data quality review.</p></div>
        <div class="card"><h3>Contact directly</h3><p class="muted">Message first, then get the driver's number when your request is accepted. You pay the provider directly.</p></div>
      </div>
      <p class="small muted" style="text-align:center;margin-top:20px">${pageLink('/privacy', 'Privacy')} · ${pageLink('/terms', 'Terms')} · ${pageLink('/support', 'Support')}</p>`;
  }

  function login() {
    $app.innerHTML = `
      <div class="card" style="max-width:420px;margin:20px auto">
        <h1>Log in</h1>
        <form id="f" class="stack">
          <label>Email<input name="email" type="email" required autocomplete="email"></label>
          <label>Password<input name="password" type="password" required autocomplete="current-password"></label>
          <p class="error"></p>
          <button type="submit">Log in</button>
          <p class="small muted">New here? <a href="#/register">Register as a trader</a> or <a href="#/apply">apply as a logistics provider</a>.</p>
        </form>
      </div>`;
    bindForm(document.getElementById('f'), async (d) => { await api('/api/auth/login', { body: d }); await loadMe(); go(defaultRoute()); });
  }

  function register() {
    $app.innerHTML = `
      <div class="card" style="max-width:640px;margin:20px auto">
        <h1>Register as a trader</h1>
        <p class="muted">For exporters and importers. Registration is instant, with no checks.</p>
        <form id="f" class="stack">
          <div class="fields">
            <label>Your name<input name="name" required></label>
            <label>Company<input name="company"></label>
            <label>Email<input name="email" type="email" required></label>
            <label>Mobile<input name="phone" inputmode="tel"></label>
            <label>I am an<select name="trader_type"><option value="exporter">Exporter</option><option value="importer">Importer</option><option value="both">Both</option></select></label>
            <label>Password<input name="password" type="password" minlength="6" required></label>
          </div>
          ${termsBox()}
          <p class="error"></p>
          <button type="submit">Create account</button>
          <p class="small muted">Run a logistics business? <a href="#/apply">Apply as a provider</a>.</p>
        </form>
      </div>`;
    bindForm(document.getElementById('f'), async (d) => { await api('/api/auth/register-trader', { body: d }); await loadMe(); go('#/market'); toast('Welcome! Your account is ready.'); });
  }

  function providerFormFields(p = {}, u = {}, withAccount = true) {
    const modes = (p.modes || '').split(',');
    const v = (k) => esc(p[k] ?? '');
    return `
      ${withAccount ? `
      <h3>Account</h3>
      <div class="fields">
        <label>Contact person<input name="name" required></label>
        <label>Email<input name="email" type="email" required></label>
        <label>Password<input name="password" type="password" minlength="6" required></label>
        <label>Trading name<input name="company"></label>
      </div>` : ''}
      <h3>Business details</h3>
      <div class="fields">
        <label>Registered legal name<input name="legal_name" value="${v('legal_name')}" required></label>
        <label>Mobile<input name="phone" inputmode="tel" value="${esc(u.phone ?? '')}" placeholder="10-digit mobile"></label>
        <label>GSTIN<input name="gstin" value="${v('gstin')}" maxlength="15" placeholder="22AAAAA0000A1Z5" style="text-transform:uppercase"></label>
        <label>PAN<input name="pan" value="${v('pan')}" maxlength="10" placeholder="AAAAA0000A" style="text-transform:uppercase"></label>
        <label>Licence / registration no.<input name="licence_no" value="${v('licence_no')}" placeholder="MTO, CHA, IATA or permit no."></label>
        <label>Years in operation<input name="years_in_operation" type="number" min="0" value="${v('years_in_operation')}"></label>
        <label class="full">Transport modes
          <span class="checks">${['rail', 'road', 'ship', 'air'].map((m) => `<label><input type="checkbox" name="modes" value="${m}" ${modes.includes(m) ? 'checked' : ''}> ${m === 'ship' ? 'Sea' : m[0].toUpperCase() + m.slice(1)}</label>`).join('')}</span>
        </label>
        <label class="full">Address<input name="address" value="${v('address')}"></label>
        <label>City<input name="city" value="${v('city')}"></label>
        <label>State<input name="state" value="${v('state')}"></label>
        <label>PIN code<input name="pincode" value="${v('pincode')}" maxlength="6" inputmode="numeric"></label>
        <label>Website<input name="website" value="${v('website')}"></label>
        <label class="full">Fleet and capacity details<textarea name="fleet_details" rows="3" placeholder="e.g. 8 x 32ft trucks, NVOCC with 30 TEU/month on Chennai–Gulf">${v('fleet_details')}</textarea></label>
      </div>`;
  }

  function apply() {
    $app.innerHTML = `
      <div class="card" style="max-width:820px;margin:20px auto">
        <h1>Apply as a logistics provider</h1>
        <p class="muted">Rail, road, sea and air operators can list spare space once approved. We score the completeness and accuracy of your details, then inspect your yard, fleet or office. Approval follows a passed inspection.</p>
        <form id="f" class="stack">
          ${providerFormFields()}
          ${termsBox()}
          <p class="error"></p>
          <button type="submit">Submit application</button>
        </form>
      </div>`;
    bindForm(document.getElementById('f'), async (d) => {
      const r = await api('/api/auth/apply-provider', { body: d });
      await loadMe(); go('#/provider');
      toast(`Application submitted. Data quality score: ${r.quality.score}/100`);
    });
  }

  // ---------- trips: search, results, details ----------
  const MODE_NAMES = { road: 'Road', rail: 'Rail', ship: 'Sea', air: 'Air' };
  const kg = (n) => `${Number(n).toLocaleString('en-IN')} kg`;
  const dayLabel = (d) => {
    const days = Math.round((Date.parse(d) - Date.parse(today())) / 864e5);
    return days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : new Date(d + 'T00:00:00').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
  };
  const whenText = (t) => `${dayLabel(t.departure_date)}${t.departure_time ? `, ${t.departure_time}` : ''}`;
  const stars = (o) => (o.reviews ? `<span class="rating">★ ${o.rating} <span class="muted">(${o.reviews})</span></span>` : '<span class="muted small">No ratings yet</span>');
  const CITIES = ['Ahmedabad', 'Bengaluru', 'Chennai', 'Coimbatore', 'Delhi', 'Dubai', 'Ernakulam', 'Hosur', 'Hyderabad', 'JNPT, Mumbai', 'Kochi', 'Kolkata', 'Ludhiana', 'Madurai', 'Mumbai', 'Mundra Port', 'Nagpur', 'Pune', 'Salem', 'Surat', 'Thoothukudi', 'Tiruchirappalli', 'Tiruppur', 'Vijayawada', 'Visakhapatnam'];
  const cityList = `<datalist id="cities">${CITIES.map((c) => `<option>${c}</option>`).join('')}</datalist>`;

  function tripCard(c) {
    const m = c.match || { from_pos: 0, to_pos: c.points.length - 1, from: c.origin, to: c.destination, price_per_cbm: c.price_per_cbm, available_cbm: c.available_cbm, available_kg: c.available_kg };
    const part = m.from_pos > 0 || m.to_pos < c.points.length - 1;
    return `
      <a class="card trip" data-cid="${c.id}" href="#/trip/${c.id}/${m.from_pos}/${m.to_pos}">
        <div class="row spread"><b>${esc(whenText(c))}</b><span class="price">${inr(m.price_per_cbm)}<small> / CBM</small></span></div>
        <ol class="line"><li>${esc(m.from)}</li><li>${esc(m.to)}</li></ol>
        ${part ? `<div class="small muted">Part of ${esc(c.origin)} to ${esc(c.destination)}</div>` : c.stops.length ? `<div class="small muted">Via ${esc(c.stops.map((s) => s.place).join(', '))}</div>` : ''}
        <div class="small"><b>${m.available_cbm > 0 ? `${m.available_cbm} CBM · ${kg(m.available_kg)} free` : 'Full'}</b></div>
        <div class="row spread foot"><span><b>${esc(c.provider_company || c.provider_name)}</b> ${stars(c)}</span>
          <span class="row tags"><span class="pill ${esc(c.mode)}">${MODE_NAMES[c.mode]}</span>${c.instant_book ? '<span class="pill approved">⚡ Instant</span>' : ''}</span></div>
      </a>`;
  }

  async function market() {
    const q = new URLSearchParams(location.hash.split('?')[1] || '');
    const isTrader = state.user.role === 'trader';
    $app.innerHTML = `
      <div class="stack medium">
        <div class="row spread"><h1 style="margin:0">Where is your cargo going?</h1><span class="live ${state.socket?.connected ? '' : 'off'}">Live</span></div>
        <form id="filters" class="card stack">
          <div class="fields search">
            <label>From<input name="origin" list="cities" placeholder="e.g. Tiruppur" autocomplete="off"></label>
            <label>To<input name="destination" list="cities" placeholder="e.g. Mumbai" autocomplete="off"></label>
            <label>Date<input name="date" type="date" min="${today()}"></label>
          </div>${cityList}
          <details id="more"><summary>More filters</summary><div class="fields search" style="margin-top:12px">
            <label>Transport<select name="mode"><option value="">Any</option>${Object.entries(MODE_NAMES).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></label>
            <label>Space needed (CBM)<input name="min_cbm" type="number" step="0.1" min="0"></label>
            <label>Weight (kg)<input name="min_kg" type="number" step="1" min="0"></label>
            <label>Sort by<select name="sort"><option value="">Earliest departure</option><option value="price">Lowest price</option><option value="space">Most free space</option></select></label>
          </div></details>
          <div class="row"><button type="submit">Search</button><button type="reset" class="secondary">Clear</button></div>
        </form>
        <div id="grid" class="stack"></div>
      </div>`;
    const f = document.getElementById('filters');
    for (const [k, v] of q) if (f.elements[k]) f.elements[k].value = v;
    if (['mode', 'min_cbm', 'min_kg', 'sort'].some((k) => q.get(k))) document.getElementById('more').open = true;
    const load = async () => {
      const params = new URLSearchParams(Object.entries(formData(f)).filter(([, v]) => v));
      history.replaceState(null, '', `#/market${String(params) ? `?${params}` : ''}`); // so Back returns to the same results
      const { containers } = await api('/api/containers?' + params);
      state.containers = new Map(containers.map((c) => [c.id, c]));
      const grid = document.getElementById('grid');
      if (!grid) return;
      const from = params.get('origin'); const to = params.get('destination');
      const alert = isTrader && from && to ? `<div class="card row spread"><span>Get told when a new ${esc(from)} to ${esc(to)} trip is posted${params.get('date') ? ` for ${esc(dayLabel(params.get('date')))}` : ''}.</span><button class="secondary" id="mk-alert">Create alert</button></div>` : '';
      grid.innerHTML = (containers.length ? `<p class="muted small">${containers.length} trip${containers.length === 1 ? '' : 's'}</p>${containers.map(tripCard).join('')}`
        : `<div class="card empty">No trips match your search right now.${params.get('date') ? ' Try another date, or clear it to see every day.' : ''}</div>`) + alert;
      const mk = document.getElementById('mk-alert');
      if (mk) mk.onclick = async () => {
        try { await api('/api/alerts', { body: { origin: from, destination: to, date: params.get('date') || '' } }); toast('Alert created. See it under Account.'); mk.disabled = true; } catch (e) { toast(e.message); }
      };
    };
    state.reloadMarket = load;
    const search = () => load().catch((e) => toast(e.message));
    f.addEventListener('submit', (e) => { e.preventDefault(); search(); });
    f.addEventListener('reset', () => setTimeout(search));
    await load();
  }

  async function trip(id, from, to) {
    const { container: c } = await api(`/api/containers/${Number(id)}`);
    const last = c.points.length - 1;
    const pick = { from: Math.min(Math.max(Number(from) || 0, 0), last - 1), to: Number(to) || last };
    if (pick.to <= pick.from || pick.to > last) pick.to = last;
    const u = state.user;
    const mine = c.provider_id === u.id;
    // Same sums as the server's segment(): the fullest leg on the way decides what fits.
    const part = () => {
      const legs = c.legs.slice(pick.from, pick.to);
      return {
        price: +(c.points[pick.to].price - c.points[pick.from].price).toFixed(2),
        cbm: Math.max(0, +(c.capacity_cbm - c.provider_used_cbm - Math.max(...legs.map((l) => l.cbm))).toFixed(2)),
        kg: Math.max(0, +(c.capacity_kg - c.provider_used_kg - Math.max(...legs.map((l) => l.kg))).toFixed(1)),
      };
    };
    const draw = () => {
      const p = part();
      const options = (min, max, sel) => c.points.slice(min, max + 1).map((x, i) => `<option value="${min + i}" ${min + i === sel ? 'selected' : ''}>${esc(x.place)}</option>`).join('');
      $app.innerHTML = `
        <div class="stack medium" id="trip" data-cid="${c.id}">
          <a href="#/market" class="small" id="back">← Back to results</a>
          <h1>${esc(whenText(c))}</h1>
          <div class="card">
            <ol class="line full">${c.points.map((x, i) => `<li class="${i < pick.from || i > pick.to ? 'off' : ''}">${esc(x.place)}${i === last && c.arrival_date ? `<span class="small muted"> · arrives ${fmtDate(c.arrival_date)}</span>` : ''}</li>`).join('')}</ol>
            ${c.stops.length && u.role === 'trader' ? `<div class="fields search" style="margin-top:12px"><label>Load at<select id="from">${options(0, last - 1, pick.from)}</select></label><label>Unload at<select id="to">${options(pick.from + 1, last, pick.to)}</select></label></div>` : ''}
          </div>
          <div class="card">
            <div class="row spread"><span>Price per CBM</span><b class="score">${inr(p.price)}</b></div>
            <div class="stats two"><div><b>${p.cbm}</b><span>CBM free</span></div><div><b>${Number(p.kg).toLocaleString('en-IN')}</b><span>kg free</span></div></div>
            <p class="small muted" style="margin-bottom:0">No payment in the app. You pay the provider directly.</p>
          </div>
          <div class="card">
            <a class="person" href="#/user/${c.provider_id}"><span class="avatar">${esc((c.provider_company || c.provider_name)[0])}</span><span><b>${esc(c.provider_company || c.provider_name)}</b><br>${stars(c)} <span class="pill approved">✓ Inspected</span></span><span class="chev">›</span></a>
            ${c.contact_name ? `<p class="small">Driver or contact: <b>${esc(c.contact_name)}</b>${c.contact_phone ? ` · ${callLink(c.contact_phone)}` : ''}</p>` : ''}
            ${!c.contact_phone && u.role === 'trader' ? '<p class="small muted">You get the phone number when your booking is confirmed. Until then, send a message.</p>' : ''}
            <ul class="facts small">
              <li>${c.instant_book ? '⚡ Your booking is confirmed instantly' : 'The provider accepts or declines each request, within 24 hours'}</li>
              <li>${MODE_NAMES[c.mode]} · ${esc(c.container_type)}</li>
              ${c.cargo_details ? `<li>${esc(c.cargo_details)}</li>` : ''}${c.notes ? `<li>${esc(c.notes)}</li>` : ''}
            </ul>
            ${u.role === 'trader' ? `<div class="row"><button class="secondary" id="msg">Message provider</button><button class="ghost" id="rep">Report</button></div>` : ''}
          </div>
          ${mine ? `<a class="btn" href="#/publish/${c.id}">Edit this trip</a>` : ''}
          ${u.role === 'trader' ? `<div class="cta">${c.listed && p.cbm > 0 ? `<button data-book>${c.instant_book ? '⚡ Book space' : 'Ask for space'}</button>` : `<button disabled>${c.listed ? 'Full' : 'No longer open'}</button>`}</div>` : ''}
        </div>`;
      const on = (sel, ev, fn) => { const el = $app.querySelector(sel); if (el) el[ev] = fn; };
      on('#back', 'onclick', (e) => { if (state.moves > 1) { e.preventDefault(); history.back(); } });
      on('#from', 'onchange', (e) => { pick.from = Number(e.target.value); if (pick.to <= pick.from) pick.to = last; draw(); });
      on('#to', 'onchange', (e) => { pick.to = Number(e.target.value); draw(); });
      on('#msg', 'onclick', () => startChat({ provider_id: c.provider_id, container_id: c.id }));
      on('#rep', 'onclick', () => reportUser({ user_id: c.provider_id, container_id: c.id }, c.provider_company || c.provider_name));
      on('[data-book]', 'onclick', () => openBooking(c, pick, part()));
    };
    draw();
  }

  let marketTimer;
  function onContainerUpdate(c) {
    const r = route();
    if (r.name === 'market') { // the server decides what matches, so ask it again
      clearTimeout(marketTimer);
      marketTimer = setTimeout(() => { if (route().name === 'market') state.reloadMarket?.().catch(() => {}); }, 400);
    }
    if (r.name === 'trip' && Number(r.args[0]) === c.id && !document.querySelector('.modal-bg')) render();
    if (r.name === 'provider' && c.provider_id === state.user.id && !document.querySelector('.modal-bg')) render();
  }

  function openBooking(c, pick, p) {
    const m = modal(`
      <h2>${c.instant_book ? 'Book space' : 'Ask for space'}</h2>
      <p><b>${esc(c.points[pick.from].place)} → ${esc(c.points[pick.to].place)}</b><br><span class="small muted">${esc(whenText(c))} · ${esc(c.provider_company || c.provider_name)} · ${p.cbm} CBM and ${kg(p.kg)} free</span></p>
      <form id="bk" class="stack">
        <div class="fields">
          <label>Space needed (CBM)<input name="cbm" type="number" step="0.1" min="0.1" max="${p.cbm}" required></label>
          <label>Gross weight (kg)<input name="weight_kg" type="number" step="1" min="1" max="${p.kg}" required></label>
          <label class="full">What are you shipping?<input name="cargo_description" required maxlength="500" placeholder="e.g. 40 cartons of cotton garments"></label>
          <label class="full">Your phone number<input name="contact_phone" inputmode="tel" value="${esc(state.user.phone || '')}" required></label>
        </div>
        <div class="row spread"><span>Estimated price</span><b id="bk-total" class="score">${inr(0)}</b></div>
        <p class="small muted">${c.instant_book ? 'Your space is confirmed at once.' : 'The provider answers within 24 hours. Space is held only after they accept.'} Phone numbers are shared once it is confirmed, and you pay the provider directly.</p>
        <p class="error"></p>
        <div class="row"><button type="submit">${c.instant_book ? 'Confirm booking' : 'Send request'}</button><button type="button" class="secondary" data-close>Cancel</button></div>
      </form>`);
    const form = m.querySelector('#bk');
    form.cbm.addEventListener('input', () => { m.querySelector('#bk-total').textContent = inr((Number(form.cbm.value) || 0) * p.price); });
    bindForm(form, async (d) => {
      const { booking: b } = await api('/api/bookings', { body: { ...d, container_id: c.id, from_pos: pick.from, to_pos: pick.to } });
      m.remove();
      const done = modal(b.contact ? `
        <h2>Space booked</h2>
        <p>Call <b>${esc(b.contact.name)}</b> (${esc(b.contact.company)}) to agree pickup and payment.</p>
        <p class="score">${callLink(b.contact.phone)}</p>
        <div class="row"><button data-close id="bk-done">See my bookings</button></div>` : `
        <h2>Request sent</h2>
        <p>We will tell you when <b>${esc(c.provider_company || c.provider_name)}</b> answers. You will get the driver's phone number once they accept.</p>
        <div class="row"><button data-close id="bk-done">See my bookings</button></div>`);
      done.querySelector('#bk-done').onclick = () => go('#/bookings');
    });
  }

  function cancelBooking(id) {
    const m = modal(`
      <h2>Cancel this booking?</h2>
      <p>The space is released for other traders. Call the other person too if you have already agreed a pickup.</p>
      <div class="row"><button class="danger" id="cx-yes">Cancel booking</button><button class="secondary" data-close>Keep it</button></div>`);
    m.querySelector('#cx-yes').onclick = async () => {
      m.remove();
      try { await api(`/api/bookings/${id}/cancel`, { method: 'POST' }); toast('Booking cancelled'); } catch (e) { toast(e.message); }
      render();
    };
  }

  function rate(id, name) {
    const m = modal(`<h2>How was your trip with ${esc(name)}?</h2><form class="stack">
      <div class="stars" role="radiogroup" aria-label="Rating">${[5, 4, 3, 2, 1].map((n) => `<input type="radio" name="rating" id="st${n}" value="${n}" required><label for="st${n}" title="${n} of 5">★</label>`).join('')}</div>
      <label>Say a few words (optional)<textarea name="comment" rows="3" maxlength="500"></textarea></label>
      <p class="small muted">Ratings are shown once you have both rated, or after 14 days.</p>
      <p class="error"></p><div class="row"><button type="submit">Send rating</button><button type="button" class="secondary" data-close>Not now</button></div></form>`);
    bindForm(m.querySelector('form'), async (d) => { await api(`/api/bookings/${id}/review`, { body: d }); m.remove(); toast('Thank you for rating'); render(); });
  }

  // ---------- bookings, as either side sees them ----------
  const STATUS_TEXT = { pending: 'Waiting for answer', confirmed: 'Confirmed', declined: 'Declined', expired: 'No answer in time', cancelled: 'Cancelled' };

  function bookingCard(b, asProvider) {
    const name = asProvider ? b.other.name : b.other.company || b.other.name;
    return `
      <article class="card booking">
        <div class="row spread"><b>${esc(whenText(b))}</b><span class="pill ${esc(b.status)}">${STATUS_TEXT[b.status]}</span></div>
        <ol class="line"><li>${esc(b.from)}</li><li>${esc(b.to)}</li></ol>
        <p class="small">${b.cbm} CBM · ${kg(b.weight_kg)} · about ${inr(b.amount_paise / 100)}<br>${esc(b.cargo_description)}</p>
        <a class="person" href="#/user/${b.other.id}"><span class="avatar">${esc(name[0])}</span><span><b>${esc(name)}</b>${asProvider && b.other.company ? `<br><span class="small muted">${esc(b.other.company)}</span>` : ''}<br>${stars(b.other)}</span><span class="chev">›</span></a>
        ${b.contact ? `<div class="contact row spread"><span>${asProvider ? 'Call the trader' : `Call ${esc(b.contact.name)}`}</span>${callLink(b.contact.phone)}</div>` : ''}
        <div class="row">
          ${asProvider && b.status === 'pending' ? `<button data-answer="accept" data-id="${b.id}">Accept</button><button class="secondary" data-answer="decline" data-id="${b.id}">Decline</button>` : ''}
          ${b.can_review ? `<button data-rate="${b.id}" data-name="${esc(name)}">Rate this trip</button>` : ''}
          <button class="${asProvider && b.status === 'pending' ? 'ghost' : 'secondary'}" data-chat="${b.other.id}" data-container="${b.container_id}">Message</button>
          ${!b.left && (b.status === 'confirmed' || (b.status === 'pending' && !asProvider)) ? `<button class="ghost" data-cancel="${b.id}">Cancel</button>` : ''}
        </div>
      </article>`;
  }

  function onBookingClick(e) {
    const hit = (k) => e.target.closest(`[data-${k}]`);
    const c = hit('cancel'); if (c) cancelBooking(c.dataset.cancel);
    const r = hit('rate'); if (r) rate(r.dataset.rate, r.dataset.name);
    const ch = hit('chat'); if (ch) startChat({ [state.user.role === 'trader' ? 'provider_id' : 'trader_id']: Number(ch.dataset.chat), container_id: Number(ch.dataset.container) });
    const a = hit('answer');
    if (a) {
      a.disabled = true;
      api(`/api/bookings/${a.dataset.id}/${a.dataset.answer}`, { method: 'POST' })
        .then(() => toast(a.dataset.answer === 'accept' ? 'Accepted. You can now call each other.' : 'Request declined')).catch((ex) => toast(ex.message)).finally(render);
    }
  }

  async function bookings() {
    const { bookings: list } = await api('/api/bookings');
    const now = list.filter((b) => !b.left && ['pending', 'confirmed'].includes(b.status));
    const past = list.filter((b) => !now.includes(b));
    $app.innerHTML = `
      <div class="stack medium"><h1>My bookings</h1>
        ${now.map((b) => bookingCard(b)).join('') || '<div class="card empty">No upcoming bookings. <a href="#/market">Find a trip</a></div>'}
        ${past.length ? `<h2>Past</h2>${past.map((b) => bookingCard(b)).join('')}` : ''}
      </div>`;
    $app.onclick = onBookingClick;
  }

  // ---------- profiles and notifications ----------
  async function user(id) {
    const { profile: p, reviews } = await api(`/api/users/${Number(id)}/profile`);
    $app.innerHTML = `
      <div class="stack medium">
        <div class="card"><div class="person"><span class="avatar big">${esc((p.company || p.name)[0])}</span><span><h1 style="margin:0">${esc(p.company || p.name)}</h1>${p.company ? `<span class="muted">${esc(p.name)}</span><br>` : ''}${stars(p)}</span></div>
          <ul class="facts">
            ${p.verified ? '<li>✓ Inspected and approved provider</li>' : ''}
            <li>${p.trips} past trip${p.trips === 1 ? '' : 's'} on CargoSpace</li>
            <li>Member since ${fmtDate(p.created_at)}</li>
            ${p.modes ? `<li>${p.modes.split(',').map((x) => MODE_NAMES[x]).join(', ')}${p.city ? ` · ${esc(p.city)}, ${esc(p.state)}` : ''}</li>` : ''}
            ${p.fleet_details ? `<li>${esc(p.fleet_details)}</li>` : ''}
          </ul></div>
        <div class="card"><h2>Ratings</h2>${reviews.length ? reviews.map((r) => `<div class="review"><b>${'★'.repeat(r.rating)}<span class="muted">${'★'.repeat(5 - r.rating)}</span></b> <span class="small muted">${esc(r.author || 'A former member')} · ${fmtDate(r.created_at)}</span>${r.comment ? `<p>${esc(r.comment)}</p>` : ''}</div>`).join('') : '<p class="muted">No ratings yet.</p>'}</div>
      </div>`;
  }

  async function notifications() {
    const { notifications: list } = await api('/api/notifications');
    $app.innerHTML = `<div class="stack medium"><h1>Notifications</h1>${list.length ? `<div class="card notes">${list.map((n) => `<a href="${esc(n.link || '#/')}" class="${n.read_at ? '' : 'new'}">${esc(n.body)}<br><span class="small muted">${fmtDate(n.created_at)}, ${fmtTime(n.created_at)}</span></a>`).join('')}</div>` : '<div class="card empty">Nothing yet. Requests, answers and trip alerts appear here.</div>'}</div>`;
    await api('/api/notifications/read', { method: 'POST' });
    state.notes = 0; renderNav();
  }

  // ---------- provider ----------
  function statusSteps(status) {
    const order = ['submitted', 'inspection_scheduled', 'approved'];
    const idx = order.indexOf(status);
    const names = { submitted: 'Data review', inspection_scheduled: 'Inspection', approved: 'Approved' };
    if (status === 'rejected' || status === 'changes_requested') return `<div class="steps"><span class="done">Submitted</span><span class="now">${status === 'rejected' ? 'Rejected' : 'Changes requested'}</span></div>`;
    return `<div class="steps">${order.map((s, i) => `<span class="${i < idx || status === 'approved' ? 'done' : i === idx ? 'now' : ''}">${names[s]}</span>`).join('')}</div>`;
  }

  function qualityList(checks) {
    return `<ul class="qual">${checks.map((c) => `<li class="${c.pass ? 'pass' : 'fail'}">${esc(c.label)}${c.hint ? ` <span class="small muted">: ${esc(c.hint)}</span>` : ''}</li>`).join('')}</ul>`;
  }

  async function provider() {
    await loadMe();
    const p = state.provider;
    if (p.status !== 'approved') {
      const editable = ['submitted', 'changes_requested', 'rejected'].includes(p.status);
      $app.innerHTML = `
        <div class="stack">
          <div class="card">
            <div class="row spread"><h1 style="margin:0">Your provider application</h1><span class="pill ${esc(p.status)}">${esc(label(p.status))}</span></div>
            ${statusSteps(p.status)}
            ${p.status === 'submitted' ? '<p>Thanks. An administrator is reviewing your details and will schedule an inspection.</p>' : ''}
            ${p.status === 'inspection_scheduled' ? `<p>Inspection scheduled for <b>${fmtDate(p.inspection_date)}</b>${p.inspector ? ` with ${esc(p.inspector)}` : ''}.${p.inspection_passed === 1 ? ' The inspection was passed; the final decision is pending.' : p.inspection_passed === 0 ? ' The inspection did not pass.' : ''}</p>` : ''}
            ${p.decision_note ? `<p><b>Note from the reviewer:</b> ${esc(p.decision_note)}</p>` : ''}
            <div class="row"><div><div class="muted small">Data quality score</div><div class="score">${p.quality_score}/100</div></div><div class="small muted">Approval needs at least ${p.min_score} and a passed inspection.</div></div>
            ${qualityList(p.quality_report)}
          </div>
          ${editable ? `<div class="card"><h2>Update your details</h2><p class="muted small">Improving missing or invalid details raises your score. Saving resubmits the application.</p>
            <form id="f" class="stack">${providerFormFields(p, state.user, false)}<p class="error"></p><button type="submit">Save and resubmit</button></form></div>` : ''}
        </div>`;
      const f = document.getElementById('f');
      if (f) bindForm(f, async (d) => { const r = await api('/api/provider/application', { method: 'PUT', body: d }); toast(`Resubmitted. Score: ${r.quality.score}/100`); render(); });
      return;
    }
    const [{ containers }, { bookings: bks }] = await Promise.all([api('/api/provider/containers'), api('/api/provider/bookings')]);
    const waiting = bks.filter((b) => b.status === 'pending');
    const coming = bks.filter((b) => b.status === 'confirmed' && !b.left);
    const past = bks.filter((b) => b.status === 'confirmed' && b.left);
    const tripRow = (c) => `<a class="card trip" href="#/publish/${c.id}" data-edit="${c.id}">
      <div class="row spread"><b>${esc(whenText(c))}</b><span class="pill ${c.status === 'open' ? 'approved' : ''}">${esc(c.status)}</span></div>
      <ol class="line"><li>${esc(c.origin)}</li>${c.stops.length ? `<li class="off">${esc(c.stops.map((s) => s.place).join(', '))}</li>` : ''}<li>${esc(c.destination)}</li></ol>
      <div class="small">${esc(c.code)} · <b>${c.available_cbm} of ${c.capacity_cbm} CBM free</b> · ${inr(c.price_per_cbm)} / CBM</div></a>`;
    $app.innerHTML = `
      <div class="stack medium">
        <div class="row spread"><h1 style="margin:0">My trips</h1><a class="btn" id="add" href="#/publish">+ Publish a trip</a></div>
        ${waiting.length ? `<h2>Requests to answer (${waiting.length})</h2>${waiting.map((b) => bookingCard(b, true)).join('')}` : ''}
        ${coming.length ? `<h2>Confirmed bookings</h2>${coming.map((b) => bookingCard(b, true)).join('')}` : ''}
        <h2>Published trips</h2>
        ${containers.map(tripRow).join('') || '<div class="card empty">Publish your first trip so traders can ask for your spare space.</div>'}
        ${past.length ? `<h2>Past bookings</h2>${past.map((b) => bookingCard(b, true)).join('')}` : ''}
      </div>`;
    $app.onclick = onBookingClick;
  }

  // Publishing a trip, one short step at a time.
  async function publish(id) {
    if (!state.provider || state.user.provider_status !== 'approved') return go('#/provider');
    let c = null;
    if (id) {
      c = (await api(`/api/containers/${Number(id)}`)).container;
      if (c.provider_id !== state.user.id) return go('#/provider');
    }
    const v = (k, d = '') => esc(c ? c[k] ?? d : d);
    const modes = (state.provider.modes || '').split(',');
    const minDate = c && c.departure_date < today() ? c.departure_date : today();
    const stopRow = (s = {}) => `<div class="stop row"><label>Stop<input data-stop="place" list="cities" value="${esc(s.place ?? '')}" maxlength="120" required autocomplete="off"></label><button type="button" class="ghost" data-del aria-label="Remove stop">✕</button></div>`;
    $app.innerHTML = `
      <div class="medium"><div class="card">
        <h1>${c ? 'Edit trip' : 'Publish a trip'}</h1><div class="dots" id="dots"></div>
        <form id="pf" class="stack" novalidate>${cityList}
          <fieldset><legend>What is your route?</legend>
            <label>Leaving from<input name="origin" list="cities" value="${v('origin')}" required maxlength="120" autocomplete="off"></label>
            <div id="stops" class="stack">${(c?.stops || []).map(stopRow).join('')}</div>
            <button type="button" class="secondary" id="add-stop">+ Add a stop on the way</button>
            <label>Going to<input name="destination" list="cities" value="${v('destination')}" required maxlength="120" autocomplete="off"></label>
            <p class="small muted">Stops help you fill more space. Traders can book just part of the way.</p>
          </fieldset>
          <fieldset><legend>When are you leaving?</legend>
            <div class="fields"><label>Date<input name="departure_date" type="date" min="${minDate}" value="${v('departure_date')}" required></label>
            <label>Time<input name="departure_time" type="time" value="${v('departure_time')}"></label>
            <label>Arrival date (if known)<input name="arrival_date" type="date" value="${v('arrival_date')}"></label></div>
          </fieldset>
          <fieldset><legend>What space do you have?</legend>
            <div class="fields">
              <label>Transport<select name="mode">${modes.map((x) => `<option value="${x}" ${c?.mode === x ? 'selected' : ''}>${MODE_NAMES[x]}</option>`).join('')}</select></label>
              <label>Vehicle or container type<input name="container_type" value="${v('container_type')}" required list="ctypes" maxlength="60" placeholder="e.g. 32ft MXL truck"></label>
              <datalist id="ctypes"><option>14ft truck</option><option>20ft truck</option><option>32ft MXL truck</option><option>20ft container</option><option>40ft container</option><option>40ft HC container</option><option>Rail wagon (BLCA)</option><option>Air ULD (LD3)</option></datalist>
              <label>Vehicle or container number<input name="code" value="${v('code')}" required maxlength="40" placeholder="e.g. TN09AX4521"></label>
              <span></span>
              <label>Total space (CBM)<input name="capacity_cbm" type="number" step="0.1" min="0.1" value="${v('capacity_cbm')}" required></label>
              <label>Total weight (kg)<input name="capacity_kg" type="number" step="1" min="1" value="${v('capacity_kg')}" required></label>
              <label>Already filled (CBM)<input name="provider_used_cbm" type="number" step="0.1" min="0" value="${v('provider_used_cbm', 0)}"></label>
              <label>Already filled (kg)<input name="provider_used_kg" type="number" step="1" min="0" value="${v('provider_used_kg', 0)}"></label>
              <label class="full">What can you carry?<input name="cargo_details" value="${v('cargo_details')}" maxlength="500" placeholder="e.g. Dry cartons only, no liquids"></label>
            </div>
          </fieldset>
          <fieldset><legend>Price and contact</legend>
            <p class="small muted">Set the price per CBM from <b id="p-from"></b> to each place. Traders pay you directly.</p>
            <div id="prices" class="stack"></div>
            <div class="fields">
              <label>Driver or contact name<input name="driver_name" value="${v('driver_name')}" maxlength="120" required></label>
              <label>Driver or contact phone<input name="driver_phone" value="${v('driver_phone')}" inputmode="tel" maxlength="20" required placeholder="10-digit mobile"></label>
              <label class="full">Notes for traders<input name="notes" value="${v('notes')}" maxlength="500" placeholder="Pickup point, cut-off time"></label>
              ${c ? `<label>Status<select name="status">${['open', 'closed', 'departed'].map((s) => `<option ${c.status === s ? 'selected' : ''}>${s}</option>`).join('')}</select></label>` : ''}
            </div>
            <label class="agree"><input type="checkbox" name="instant_book" value="1" ${c?.instant_book ? 'checked' : ''}><span><b>⚡ Instant booking.</b> Accept every booking that fits, without checking it first.</span></label>
            <p class="small muted">The phone number is shown only to traders with a confirmed booking.</p>
          </fieldset>
          <p class="error"></p>
          <div class="row"><button type="button" class="secondary" id="prev">Back</button><button type="button" id="next">Next</button><button type="submit" id="send">${c ? 'Save changes' : 'Publish trip'}</button></div>
        </form></div></div>`;
    const f = document.getElementById('pf');
    const steps = [...f.querySelectorAll('fieldset')];
    const stopsBox = document.getElementById('stops');
    const places = () => [...stopsBox.querySelectorAll('[data-stop=place]')].map((x) => x.value.trim());
    const typed = new Map((c?.stops || []).map((s) => [s.place, s.price_per_cbm])); // keeps prices when stepping back and forth
    if (c) typed.set(c.destination, c.price_per_cbm);
    let at = 0;
    const show = () => {
      steps.forEach((s, i) => { s.hidden = i !== at; });
      document.getElementById('dots').innerHTML = steps.map((_, i) => `<i class="${i <= at ? 'on' : ''}"></i>`).join('');
      document.getElementById('prev').hidden = at === 0;
      document.getElementById('next').hidden = at === steps.length - 1;
      document.getElementById('send').hidden = at !== steps.length - 1;
      if (at === steps.length - 1) {
        document.getElementById('p-from').textContent = f.origin.value;
        document.getElementById('prices').innerHTML = [...places(), f.destination.value.trim()].map((p) => `<label class="price-row"><span>${esc(p)}</span><input data-price="${esc(p)}" type="number" min="1" step="1" value="${esc(typed.get(p) ?? '')}" placeholder="₹" required></label>`).join('');
      }
      scrollTo(0, 0);
    };
    const valid = () => { const bad = [...steps[at].querySelectorAll('input,select')].find((x) => !x.checkValidity()); bad?.reportValidity(); return !bad; };
    const next = () => { if (valid()) { at += 1; show(); } };
    document.getElementById('next').onclick = next;
    document.getElementById('prev').onclick = () => { at -= 1; show(); };
    document.getElementById('add-stop').onclick = () => { stopsBox.insertAdjacentHTML('beforeend', stopRow()); stopsBox.lastElementChild.querySelector('input').focus(); };
    stopsBox.onclick = (e) => e.target.closest('[data-del]')?.closest('.stop').remove();
    document.getElementById('prices').oninput = (e) => typed.set(e.target.dataset.price, e.target.value);
    f.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.tagName === 'INPUT' && at < steps.length - 1) { e.preventDefault(); next(); } });
    show();
    bindForm(f, async (d) => {
      if (!valid()) return;
      const prices = [...f.querySelectorAll('[data-price]')].map((x) => x.value);
      const body = { ...d, instant_book: d.instant_book ? 1 : 0, price_per_cbm: prices[prices.length - 1], stops: places().map((place, i) => ({ place, price_per_cbm: prices[i] })) };
      if (c) await api(`/api/provider/containers/${c.id}`, { method: 'PATCH', body });
      else await api('/api/provider/containers', { body });
      toast(c ? 'Saved' : 'Published. Traders can find it now.'); go('#/provider');
    });
  }

  // ---------- admin ----------
  async function admin() {
    const [{ providers, min_score: min }, { reports }] = await Promise.all([api('/api/admin/providers'), api('/api/admin/reports')]);
    $app.innerHTML = `
      <div class="stack">
        <h1>Provider approvals</h1>
        <p class="muted">Approve a provider only after a passed inspection and a data quality score of at least ${min}.</p>
        ${providers.length ? providers.map((p) => `
          <div class="card" data-pid="${p.user_id}">
            <div class="row spread"><div><h2 style="margin:0">${esc(p.legal_name)}</h2><div class="small muted">${esc(p.name)} · ${esc(p.email)} · ${esc(p.phone || 'no phone')}</div></div>
              <span class="pill ${esc(p.status)}">${esc(label(p.status))}</span></div>
            ${statusSteps(p.status)}
            <div class="fields" style="display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));margin-top:10px">
              <div class="small"><b>Modes:</b> ${esc(p.modes)}<br><b>GSTIN:</b> ${esc(p.gstin || '—')}<br><b>PAN:</b> ${esc(p.pan || '—')}<br><b>Licence:</b> ${esc(p.licence_no || '—')}<br>
                <b>Address:</b> ${esc([p.address, p.city, p.state, p.pincode].filter(Boolean).join(', ') || '—')}<br><b>Years:</b> ${esc(p.years_in_operation ?? '—')}<br>
                <b>Fleet:</b> ${esc(p.fleet_details || '—')}<br><b>Submitted:</b> ${fmtDate(p.submitted_at)}</div>
              <div><div class="muted small">Data quality</div><div class="score" style="color:${p.quality_score >= min ? 'var(--ok)' : 'var(--danger)'}">${p.quality_score}/100</div>${qualityList(p.quality_report)}</div>
              <div class="stack small">
                ${p.inspection_date ? `<div><b>Inspection:</b> ${fmtDate(p.inspection_date)} by ${esc(p.inspector || '—')}<br>${p.inspection_passed === null ? 'Result pending' : p.inspection_passed ? '<span class="pill approved">passed</span>' : '<span class="pill rejected">failed</span>'} ${esc(p.inspection_notes || '')}</div>` : ''}
                ${p.decision_note ? `<div><b>Decision note:</b> ${esc(p.decision_note)}</div>` : ''}
                ${['submitted', 'inspection_scheduled'].includes(p.status) ? `
                  <form data-act="schedule" class="row"><input type="date" name="inspection_date" min="${today()}" required style="max-width:170px"><input name="inspector" placeholder="Inspector" style="max-width:150px"><button type="submit" class="secondary">${p.inspection_date ? 'Reschedule' : 'Schedule inspection'}</button></form>` : ''}
                ${p.status === 'inspection_scheduled' ? `
                  <form data-act="inspection" class="stack"><textarea name="notes" rows="2" placeholder="Inspection findings" required></textarea>
                  <div class="row"><button type="submit" name="passed" value="true">Record: passed</button><button type="submit" class="danger" name="passed" value="false">Record: failed</button></div></form>` : ''}
                <form data-act="decision" class="stack"><input name="note" placeholder="Note to provider (required to reject or request changes)">
                  <div class="row">
                    ${p.status !== 'approved' ? `<button type="submit" name="decision" value="approve" ${p.inspection_passed === 1 && p.quality_score >= min ? '' : 'disabled title="Needs passed inspection and minimum data quality"'}>Approve</button>` : ''}
                    ${p.status !== 'changes_requested' ? '<button type="submit" class="secondary" name="decision" value="changes">Request changes</button>' : ''}
                    ${p.status !== 'rejected' ? `<button type="submit" class="danger" name="decision" value="reject">${p.status === 'approved' ? 'Suspend' : 'Reject'}</button>` : ''}
                  </div></form>
                <p class="error"></p>
              </div>
            </div>
          </div>`).join('') : '<div class="card empty">No applications yet.</div>'}
        <h1>Reports</h1>
        <p class="muted">Review each report within 24 hours. Suspending a user logs them out and closes their listings.</p>
        ${reports.length ? reports.map((r) => `
          <div class="card">
            <div class="row spread"><b>${esc(r.reported_name)}${r.reported_company ? ` · ${esc(r.reported_company)}` : ''}</b><span class="pill ${r.status === 'open' ? 'submitted' : ''}">${esc(r.status)}</span></div>
            <p class="small"><b>${esc(label(r.reason))}</b>, reported by ${esc(r.reporter_name || 'a deleted user')} on ${fmtDate(r.created_at)}${r.container_code ? ` about ${esc(r.container_code)}` : ''}<br>${esc(r.details || '')}</p>
            ${r.container_code ? `<p class="small muted">Listing text: ${esc([r.cargo_details, r.container_notes].filter(Boolean).join(' · ') || 'none')}</p>` : ''}
            ${r.messages.length ? `<details class="small"><summary>Last ${r.messages.length} messages</summary>${r.messages.map((m) => `<div><b>${esc(m.sender)}:</b> ${esc(m.body)}</div>`).join('')}</details>` : ''}
            <div class="row" style="margin-top:10px">${r.status === 'open' ? `<button class="secondary" data-resolve="${r.id}">Mark resolved</button>` : ''}
              <button class="${r.suspended ? 'secondary' : 'danger'}" data-suspend="${r.reported_id}" data-to="${r.suspended ? '0' : '1'}">${r.suspended ? 'Lift suspension' : 'Suspend user'}</button></div>
          </div>`).join('') : '<div class="card empty">No reports.</div>'}
      </div>`;
    $app.onclick = async (e) => {
      const rs = e.target.closest('[data-resolve]'); const su = e.target.closest('[data-suspend]');
      if (!rs && !su) return;
      try {
        if (rs) await api(`/api/admin/reports/${rs.dataset.resolve}/resolve`, { method: 'POST' });
        else await api(`/api/admin/users/${su.dataset.suspend}/suspend`, { body: { suspended: su.dataset.to === '1' } });
        toast('Saved'); render();
      } catch (ex) { toast(ex.message); }
    };
    $app.querySelectorAll('form[data-act]').forEach((f) => {
      f.addEventListener('submit', async (e) => {
        e.preventDefault();
        const card = f.closest('[data-pid]');
        const err = card.querySelector('.error'); err.textContent = '';
        const d = formData(f);
        if (e.submitter?.name) d[e.submitter.name] = e.submitter.value;
        try { await api(`/api/admin/providers/${card.dataset.pid}/${f.dataset.act}`, { body: d }); toast('Saved'); render(); } catch (ex) { err.textContent = ex.message; }
      });
    });
  }

  // ---------- chat ----------
  async function startChat(body) {
    try {
      const { conversation } = await api('/api/conversations', { body });
      go(`#/chat/${conversation.id}`);
    } catch (e) { toast(e.message); }
  }

  function reportUser(target, name) {
    const reasons = { abuse: 'Abusive or offensive', spam: 'Spam', fraud: 'Fraud or scam', false_listing: 'False listing or details', illegal_goods: 'Illegal or dangerous goods', other: 'Something else' };
    const m = modal(`<h2>Report ${esc(name)}</h2><form class="stack">
      <label>What is wrong?<select name="reason">${Object.entries(reasons).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></label>
      <label>Details (optional)<textarea name="details" rows="3" maxlength="1000"></textarea></label>
      <p class="small muted">Our team reviews reports within 24 hours. ${target.conversation_id ? 'They can read the recent messages in this chat. ' : ''}The other person is not told who reported them.</p>
      <p class="error"></p><div class="row"><button type="submit">Send report</button><button type="button" class="secondary" data-close>Cancel</button></div></form>`);
    bindForm(m.querySelector('form'), async (d) => { await api('/api/reports', { body: { ...d, ...target } }); m.remove(); toast('Thank you. We will review this report.'); });
  }

  function blockUser(id, name) {
    const m = modal(`<h2>Block ${esc(name)}?</h2><p>You will not see each other's listings or be able to message or book. You can undo this under Account.</p>
      <div class="row"><button class="danger" id="bl-yes">Block</button><button class="secondary" data-close>Cancel</button></div>`);
    m.querySelector('#bl-yes').onclick = async () => {
      m.remove();
      try { await api('/api/blocks', { body: { user_id: id } }); toast('Blocked'); } catch (e) { toast(e.message); }
      render();
    };
  }

  // ---------- account ----------
  async function account() {
    const u = state.user;
    const { blocks } = await api('/api/blocks');
    const alerts = u.role === 'trader' ? (await api('/api/alerts')).alerts : null;
    $app.innerHTML = `
      <div class="stack narrow">
        <div class="card"><h1>Account</h1>
          <p><b>${esc(u.name)}</b>${u.company ? `<br>${esc(u.company)}` : ''}<br><span class="muted">${esc(u.email)}${u.phone ? ` · ${esc(u.phone)}` : ''} · ${esc(u.role)}</span></p>
          <button class="secondary" id="logout">Log out</button></div>
        ${alerts ? `<div class="card"><h2>Trip alerts</h2>${alerts.length ? alerts.map((a) => `<div class="row spread"><span>${esc(a.origin)} → ${esc(a.destination)}${a.date ? ` · ${fmtDate(a.date)}` : ' · any day'}</span><button class="ghost" data-unalert="${a.id}">Delete</button></div>`).join('') : '<p class="muted small">Search a route, then choose Create alert.</p>'}</div>` : ''}
        <div class="card"><h2>Blocked users</h2>${blocks.length ? blocks.map((b) => `<div class="row spread"><span>${esc(b.name)}${b.company ? ` · ${esc(b.company)}` : ''}</span><button class="ghost" data-unblock="${b.id}">Unblock</button></div>`).join('') : '<p class="muted small">You have not blocked anyone.</p>'}</div>
        <div class="card"><h2>Help and legal</h2><p>${pageLink('/support', 'Support')} · ${pageLink('/privacy', 'Privacy policy')} · ${pageLink('/terms', 'Terms of use')}</p></div>
        ${u.role === 'admin' ? '' : `<div class="card"><h2>Delete account</h2><p class="small muted">Removes your profile, listings, bookings and messages for good.</p><button class="danger" id="del">Delete my account</button></div>`}
      </div>`;
    document.getElementById('logout').onclick = logout;
    $app.onclick = async (e) => {
      const b = e.target.closest('[data-unblock]'); const al = e.target.closest('[data-unalert]');
      if (!b && !al) return;
      try { await api(b ? `/api/blocks/${b.dataset.unblock}` : `/api/alerts/${al.dataset.unalert}`, { method: 'DELETE' }); } catch (ex) { toast(ex.message); }
      render();
    };
    const del = document.getElementById('del');
    if (del) del.onclick = () => {
      const m = modal(`<h2>Delete your account?</h2><p>This cannot be undone. Open bookings are cancelled and the other party is told.</p>
        <form class="stack"><label>Enter your password to confirm<input name="password" type="password" required autocomplete="current-password"></label><p class="error"></p>
        <div class="row"><button type="submit" class="danger">Delete for good</button><button type="button" class="secondary" data-close>Keep my account</button></div></form>`);
      bindForm(m.querySelector('form'), async (d) => {
        await api('/api/account/delete', { body: { email: u.email, password: d.password } });
        m.remove(); await logout(); toast('Your account has been deleted.');
      });
    };
  }

  async function chat(id) {
    const { conversations } = await api('/api/conversations');
    const active = id ? Number(id) : null;
    state.activeConvo = active;
    const other = (c) => (state.user.role === 'trader' ? (c.provider_company || c.provider_name) : (c.trader_company ? `${c.trader_name} · ${c.trader_company}` : c.trader_name));
    const cur = conversations.find((c) => c.id === active);
    $app.innerHTML = `
      <div class="card chat ${cur ? 'has-active' : ''}">
        <div class="list">${conversations.length ? conversations.map((c) => `
          <a href="#/chat/${c.id}" class="${c.id === active ? 'active' : ''}"><div class="row spread"><b>${esc(other(c))}</b>${c.unread && c.id !== active ? `<span class="badge-dot">${c.unread}</span>` : ''}</div>
          <div class="small muted">${c.container_code ? `Re: ${esc(c.container_code)} · ` : ''}${esc((c.last_body || 'No messages yet').slice(0, 60))}</div></a>`).join('')
          : `<p class="empty small">No conversations yet. ${state.user.role === 'trader' ? 'Open a trip and choose Message provider.' : 'Message a trader from your bookings list.'}</p>`}</div>
        <div class="pane">${cur ? `
          <div class="pane-head row spread"><div><a href="#/chat" class="small">← All</a> <b>${esc(other(cur))}</b>${cur.container_code ? `<div class="small muted">About ${esc(cur.container_code)}</div>` : ''}</div>
            <div class="row"><button class="ghost" id="rep">Report</button>${cur.blocked_by_me ? '' : '<button class="ghost" id="blk">Block</button>'}</div></div>
          <div class="msgs" id="msgs"></div><div class="typing" id="typing"></div>
          ${cur.blocked_by_me ? '<p class="composer small muted">You blocked this user. Unblock them under Account to chat again.</p>'
            : '<form class="composer" id="composer"><input name="body" placeholder="Type a message" autocomplete="off" required maxlength="2000"><button type="submit">Send</button></form>'}`
          : '<div class="empty">Pick a conversation</div>'}</div>
      </div>`;
    if (!cur) return;
    const { messages } = await api(`/api/conversations/${cur.id}/messages`);
    const box = document.getElementById('msgs');
    box.innerHTML = messages.map(msgHtml).join('');
    box.scrollTop = box.scrollHeight;
    refreshUnread();
    const otherId = state.user.role === 'trader' ? cur.provider_id : cur.trader_id;
    document.getElementById('rep').onclick = () => reportUser({ user_id: otherId, conversation_id: cur.id }, other(cur));
    const blk = document.getElementById('blk');
    if (blk) blk.onclick = () => blockUser(otherId, other(cur));
    const form = document.getElementById('composer');
    if (!form) return;
    let lastTyping = 0;
    form.body.addEventListener('input', () => {
      if (Date.now() - lastTyping > 1500) { lastTyping = Date.now(); state.socket?.emit('chat:typing', { conversationId: cur.id }); }
    });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = form.body.value.trim();
      if (!text) return;
      form.body.value = '';
      if (state.socket?.connected) {
        state.socket.emit('chat:send', { conversationId: cur.id, body: text }, (r) => { if (!r.ok) { toast(r.error); form.body.value ||= text; } });
      } else {
        api(`/api/conversations/${cur.id}/messages`, { body: { body: text } }).catch((ex) => toast(ex.message));
      }
    });
    if (!native) form.body.focus(); // on a phone this would pop the keyboard up over the chat
  }

  const msgHtml = (m) => `<div class="msg ${m.sender_id === state.user.id ? 'me' : ''}" data-mid="${m.id}">${esc(m.body)}<time>${fmtTime(m.created_at)}</time></div>`;

  function onChatMessage(m) {
    const box = document.getElementById('msgs');
    if (route().name === 'chat' && state.activeConvo === m.conversation_id && box) {
      if (!box.querySelector(`[data-mid="${m.id}"]`)) { box.insertAdjacentHTML('beforeend', msgHtml(m)); box.scrollTop = box.scrollHeight; }
      const prev = document.querySelector('.chat .list a.active .small');
      if (prev) prev.textContent = m.body.slice(0, 60);
      document.getElementById('typing').textContent = '';
      if (m.sender_id !== state.user.id) api(`/api/conversations/${m.conversation_id}/messages`).then(refreshUnread).catch(() => {});
      return;
    }
    if (m.sender_id !== state.user.id) {
      toast('New message');
      refreshUnread();
      if (route().name === 'chat') render();
    }
  }

  // ---------- boot ----------
  window.addEventListener('hashchange', () => { state.moves += 1; document.querySelectorAll('.modal-bg').forEach((m) => { if (!m.querySelector('#terms-form')) m.remove(); }); scrollTo(0, 0); render(); });
  const showOnline = () => { document.getElementById('offline').hidden = navigator.onLine; };
  window.addEventListener('offline', showOnline);

  async function start() {
    try { await loadMe(); await render(); } catch (e) {
      $app.innerHTML = `<div class="card empty"><p>${esc(e.message)}</p><button id="retry">Try again</button></div>`;
      document.getElementById('retry').onclick = start;
    }
  }
  window.addEventListener('online', () => { showOnline(); if (document.getElementById('retry')) start(); });

  native?.onBack(() => {
    const open = document.querySelector('.modal-bg');
    if (open) { if (!open.querySelector('#terms-form')) open.remove(); return true; }
    if (location.hash.split('?')[0] === defaultHash()) return false; // on the first screen, Back leaves the app
    if (['trip', 'user', 'publish'].includes(route().name) && state.moves > 1) history.back();
    else go(route().name === 'chat' && route().args.length ? '#/chat' : defaultHash());
    return true;
  });
  // Phones cut the live connection in the background, so catch up when the app is opened again.
  native?.onResume(() => {
    if (!state.user) return;
    state.socket?.connect();
    refreshUnread();
    if (['market', 'trip', 'chat', 'bookings', 'provider'].includes(route().name) && !document.querySelector('.modal-bg') && !document.activeElement?.matches('input,textarea,select')) render();
  });
  const defaultHash = () => (state.user ? defaultRoute() : '#/');

  (async () => { showOnline(); state.token = (await native?.loadToken()) || null; await start(); })();
})();
