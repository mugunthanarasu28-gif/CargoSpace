/* CargoSpace front end: a small hash-routed single page app with no build step. */
(() => {
  const $app = document.getElementById('app');
  const state = { user: null, provider: null, socket: null, unread: 0, containers: new Map(), activeConvo: null, token: null };
  // Inside the phone apps, native.js provides this and SERVER is the hosted address. In a browser both are empty.
  const native = window.CargoNative || null;
  const SERVER = window.CARGOSPACE_SERVER || '';

  // ---------- utilities ----------
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const inr = (n) => '₹' + Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  const fmtDate = (d) => (d ? new Date(d.length === 10 ? d + 'T00:00:00' : d.replace(' ', 'T') + 'Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
  const fmtTime = (d) => new Date(d.replace(' ', 'T') + 'Z').toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
  const label = (s) => String(s || '').replace(/_/g, ' ');
  const today = () => new Date().toISOString().slice(0, 10);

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
    const t = document.createElement('div');
    t.className = 'toast'; t.textContent = msg;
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
    s.on('container:removed', (d) => { state.containers.delete(d.id); if (route().name === 'market') drawGrid(); });
    s.on('admin:reports', () => { if (route().name === 'admin') render(); });
    s.on('booking:new', () => { toast('New booking received'); if (route().name === 'provider') render(); });
    s.on('booking:cancelled', (d) => { toast(`A booking on ${d.code} was cancelled`); if (['bookings', 'provider'].includes(route().name)) render(); });
    s.on('provider:status', async () => { await loadMe(); toast('Your application status changed'); render(); });
    s.on('admin:applications', () => { if (route().name === 'admin') render(); });
  }

  async function refreshUnread() {
    try {
      const { conversations } = await api('/api/conversations');
      state.unread = conversations.reduce((s, c) => s + c.unread, 0);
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
      if (isMarketUser()) links += link('market', 'market', 'Find space');
      if (u.role === 'trader') links += link('bookings', 'bookings', 'My bookings');
      if (u.role === 'provider') links += link('provider', 'provider', state.user.provider_status === 'approved' ? 'My containers' : 'My application');
      if (u.role === 'admin') links += link('admin', 'admin', 'Provider approvals');
      if (u.role !== 'admin' && isMarketUser()) links += link('chat', 'chat', `Messages${state.unread ? `<span class="badge-dot">${state.unread}</span>` : ''}`);
      links += link('account', 'account', 'Account');
    }
    document.body.classList.toggle('signed-in', !!u);
    nav.innerHTML = links;
    who.innerHTML = u ? `<span>${esc(u.name)} · ${esc(u.role)}</span>` : '';
  }

  // ---------- router ----------
  function route() {
    const [name = '', ...rest] = location.hash.replace(/^#\/?/, '').split('?')[0].split('/');
    return { name, args: rest };
  }

  const views = { '': home, login, register, apply, market, bookings, provider, admin, chat, account };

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
        <h1>Ship small consignments in spare container space</h1>
        <p>Exporters and importers find partially filled containers, trucks, wagons and air ULDs from verified local logistics providers, reserve the space they need and call the driver or provider directly.</p>
        <div class="row"><a class="btn" style="background:var(--accent);border-color:var(--accent);color:var(--ink)" href="#/register">I'm a trader</a><a class="btn secondary" href="#/apply">I'm a logistics provider</a><a href="#/login" style="color:#fff">Log in</a></div>
      </section>
      <div class="choices" style="margin-top:20px">
        <div class="card"><h3>Live availability</h3><p class="muted">See free space container by container, updated the moment someone books.</p></div>
        <div class="card"><h3>Verified providers</h3><p class="muted">Rail, road, sea and air providers are approved only after an inspection and a data quality review.</p></div>
        <div class="card"><h3>Contact directly</h3><p class="muted">See the driver and cargo details, then call or message to agree pickup and price. No online payment.</p></div>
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

  // ---------- marketplace ----------
  function containerCard(c) {
    const usedPct = Math.min(100, ((c.capacity_cbm - c.available_cbm) / c.capacity_cbm) * 100);
    const canBook = state.user.role === 'trader' && c.available_cbm > 0;
    return `
      <article class="card container-card" data-cid="${c.id}">
        <div class="row spread"><span class="pill ${esc(c.mode)}">${c.mode === 'ship' ? 'sea' : esc(c.mode)}</span><span class="small muted">${esc(c.container_type)} · ${esc(c.code)}</span></div>
        <h3 class="route">${esc(c.origin)}<span class="arrow">→</span>${esc(c.destination)}</h3>
        <div class="small muted">Departs ${fmtDate(c.departure_date)}${c.arrival_date ? ` · arrives ${fmtDate(c.arrival_date)}` : ''}</div>
        <div class="meter" title="${c.fill_pct}% filled"><div class="used" style="width:${usedPct}%"></div><div class="free" style="width:${100 - usedPct}%"></div></div>
        <div class="small muted">${c.fill_pct}% filled</div>
        <div class="stats">
          <div><b>${c.available_cbm}</b><span>CBM free</span></div>
          <div><b>${Number(c.available_kg).toLocaleString('en-IN')}</b><span>kg free</span></div>
          <div><b>${inr(c.price_per_cbm)}</b><span>per CBM</span></div>
        </div>
        <div class="small">By <b>${esc(c.provider_company || c.provider_name)}</b></div>
        ${c.cargo_details ? `<div class="small"><b>Cargo:</b> ${esc(c.cargo_details)}</div>` : ''}
        ${c.contact_name ? `<div class="contact"><span class="small muted">Driver / contact</span><div class="row spread"><b>${esc(c.contact_name)}</b>${callLink(c.contact_phone)}</div></div>` : ''}
        ${c.notes ? `<div class="small muted">${esc(c.notes)}</div>` : ''}
        <div class="row" style="margin-top:10px">
          ${canBook ? `<button data-book="${c.id}">Book space</button>` : ''}
          ${state.user.role === 'trader' ? `<button class="secondary" data-chat="${c.provider_id}" data-container="${c.id}">Message provider</button><button class="ghost" data-report="${c.provider_id}" data-container="${c.id}" data-name="${esc(c.provider_company || c.provider_name)}">Report</button>` : ''}
          ${c.available_cbm <= 0 ? '<span class="pill rejected">Full</span>' : ''}
        </div>
      </article>`;
  }

  async function market() {
    const q = new URLSearchParams(location.hash.split('?')[1] || '');
    $app.innerHTML = `
      <div class="stack">
        <div class="row spread"><h1 style="margin:0">Available container space</h1><span class="live ${state.socket?.connected ? '' : 'off'}">Live</span></div>
        <form id="filters" class="card"><div class="fields">
          <label>Mode<select name="mode"><option value="">Any</option><option value="road">Road</option><option value="rail">Rail</option><option value="ship">Sea</option><option value="air">Air</option></select></label>
          <label>From<input name="origin" placeholder="e.g. Chennai"></label>
          <label>To<input name="destination" placeholder="e.g. Dubai"></label>
          <label>Need at least (CBM)<input name="min_cbm" type="number" step="0.1" min="0"></label>
        </div><div class="row" style="margin-top:12px"><button type="submit">Search</button><button type="reset" class="secondary">Clear</button></div></form>
        <div id="grid" class="grid"></div>
      </div>`;
    const f = document.getElementById('filters');
    for (const [k, v] of q) if (f.elements[k]) f.elements[k].value = v;
    const load = async () => {
      const params = new URLSearchParams(Object.entries(formData(f)).filter(([, v]) => v));
      const { containers } = await api('/api/containers?' + params);
      state.containers = new Map(containers.map((c) => [c.id, c]));
      state.filters = Object.fromEntries(params);
      drawGrid();
    };
    f.addEventListener('submit', (e) => { e.preventDefault(); load(); });
    f.addEventListener('reset', () => setTimeout(load));
    document.getElementById('grid').addEventListener('click', (e) => {
      const b = e.target.closest('[data-book]'); if (b) openBooking(Number(b.dataset.book));
      const ch = e.target.closest('[data-chat]'); if (ch) startChat({ provider_id: Number(ch.dataset.chat), container_id: Number(ch.dataset.container) });
      const rp = e.target.closest('[data-report]'); if (rp) reportUser({ user_id: Number(rp.dataset.report), container_id: Number(rp.dataset.container) }, rp.dataset.name);
    });
    await load();
  }

  function drawGrid() {
    const grid = document.getElementById('grid');
    if (!grid) return;
    const list = [...state.containers.values()].sort((a, b) => a.departure_date.localeCompare(b.departure_date));
    grid.innerHTML = list.length ? list.map(containerCard).join('') : '<div class="card empty">No open containers match your search right now. New space appears here live.</div>';
  }

  function matchesFilters(c) {
    const f = state.filters || {};
    if (c.status !== 'open' || c.departure_date < today()) return false;
    if (f.mode && c.mode !== f.mode) return false;
    if (f.origin && !c.origin.toLowerCase().includes(f.origin.toLowerCase())) return false;
    if (f.destination && !c.destination.toLowerCase().includes(f.destination.toLowerCase())) return false;
    if (f.min_cbm && c.available_cbm < Number(f.min_cbm)) return false;
    return true;
  }

  function onContainerUpdate(c) {
    const r = route().name;
    if (r === 'market') {
      if (matchesFilters(c)) state.containers.set(c.id, c); else state.containers.delete(c.id);
      drawGrid();
      document.querySelector(`[data-cid="${c.id}"]`)?.classList.add('flash');
    }
    if (r === 'provider' && c.provider_id === state.user.id) render();
    const live = document.getElementById('bk-avail');
    if (live && Number(live.dataset.cid) === c.id) live.textContent = `${c.available_cbm} CBM and ${Number(c.available_kg).toLocaleString('en-IN')} kg free right now`;
  }

  function openBooking(id) {
    const c = state.containers.get(id);
    const m = modal(`
      <h2>Book space</h2>
      <p><b>${esc(c.origin)} → ${esc(c.destination)}</b><br><span class="small muted">${esc(c.container_type)} ${esc(c.code)} · departs ${fmtDate(c.departure_date)} · ${esc(c.provider_company)}</span></p>
      <p class="small live" id="bk-avail" data-cid="${c.id}">${c.available_cbm} CBM and ${Number(c.available_kg).toLocaleString('en-IN')} kg free right now</p>
      <form id="bk" class="stack">
        <div class="fields">
          <label>Space needed (CBM)<input name="cbm" type="number" step="0.1" min="0.1" max="${c.available_cbm}" required></label>
          <label>Gross weight (kg)<input name="weight_kg" type="number" step="1" min="1" max="${c.available_kg}" required></label>
          <label class="full">What are you shipping?<input name="cargo_description" required placeholder="e.g. 40 cartons of cotton garments, HS 6109"></label>
          <label class="full">Your phone number (shared with the provider)<input name="contact_phone" inputmode="tel" value="${esc(state.user.phone || '')}" required></label>
        </div>
        <div class="row spread"><span>Estimated price</span><b id="bk-total" class="score">${inr(0)}</b></div>
        <p class="small muted">Nothing is paid here. This reserves the space, and you agree price, pickup and payment directly with the provider.</p>
        <p class="error"></p>
        <div class="row"><button type="submit">Reserve space</button><button type="button" class="secondary" data-close>Cancel</button></div>
      </form>`);
    const form = m.querySelector('#bk');
    form.cbm.addEventListener('input', () => { m.querySelector('#bk-total').textContent = inr((Number(form.cbm.value) || 0) * c.price_per_cbm); });
    bindForm(form, async (d) => {
      const r = await api('/api/bookings', { body: { ...d, container_id: c.id } });
      m.remove();
      const done = modal(`
        <h2>Space reserved</h2>
        <p>Now contact <b>${esc(r.contact.name)}</b> (${esc(r.contact.company)}) to agree pickup and payment.</p>
        <p class="score">${callLink(r.contact.phone)}</p>
        <p class="small muted">The provider can see your cargo details and phone number too. You can find this contact again in My bookings.</p>
        <div class="row"><button data-close id="bk-done">See my bookings</button></div>`);
      done.querySelector('#bk-done').onclick = () => go('#/bookings');
    });
  }

  function cancelBooking(id) {
    const m = modal(`
      <h2>Cancel this booking?</h2>
      <p>The space is released for other traders. Call the other party too if you have already agreed a pickup.</p>
      <div class="row"><button class="danger" id="cx-yes">Cancel booking</button><button class="secondary" data-close>Keep it</button></div>`);
    m.querySelector('#cx-yes').onclick = async () => {
      m.remove();
      try { await api(`/api/bookings/${id}/cancel`, { method: 'POST' }); toast('Booking cancelled'); } catch (e) { toast(e.message); }
      render();
    };
  }

  // ---------- trader bookings ----------
  async function bookings() {
    const { bookings: list } = await api('/api/bookings');
    $app.innerHTML = `
      <div class="card"><h1>My bookings</h1>
      ${list.length ? `<div class="table-wrap"><table><thead><tr><th>Container</th><th>Route</th><th>Departs</th><th>Space</th><th>Est. price</th><th>Driver / contact</th><th>Status</th><th></th></tr></thead><tbody>
      ${list.map((b) => `<tr>
        <td><span class="pill ${esc(b.mode)}">${b.mode === 'ship' ? 'sea' : esc(b.mode)}</span><br>${esc(b.code)}<br><span class="small muted">${esc(b.provider_company)}</span></td>
        <td>${esc(b.origin)} → ${esc(b.destination)}<br><span class="small muted">${esc(b.cargo_description)}</span></td>
        <td>${fmtDate(b.departure_date)}</td>
        <td>${b.cbm} CBM<br><span class="small muted">${b.weight_kg} kg</span></td>
        <td>${inr(b.amount_paise / 100)}</td>
        <td>${esc(b.contact_name)}<br>${callLink(b.provider_phone)}</td>
        <td><span class="pill ${esc(b.status)}">${esc(label(b.status))}</span></td>
        <td class="row">
          <button class="secondary" data-chat="${b.provider_id}" data-container="${b.container_id}">Message</button>
          ${b.status === 'confirmed' ? `<button class="ghost" data-cancel="${b.id}">Cancel</button>` : ''}
        </td></tr>`).join('')}
      </tbody></table></div>` : '<p class="empty">No bookings yet. <a href="#/market">Find space</a></p>'}
      </div>`;
    $app.onclick = async (e) => {
      const c = e.target.closest('[data-cancel]');
      if (c) cancelBooking(c.dataset.cancel);
      const ch = e.target.closest('[data-chat]');
      if (ch) startChat({ provider_id: Number(ch.dataset.chat), container_id: Number(ch.dataset.container) });
    };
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
    $app.innerHTML = `
      <div class="stack">
        <div class="row spread"><h1 style="margin:0">My containers</h1><div class="row"><span class="live ${state.socket?.connected ? '' : 'off'}">Live</span><button id="add">+ List spare space</button></div></div>
        <div class="card table-wrap">${containers.length ? `<table><thead><tr><th>Container</th><th>Route</th><th>Driver / contact</th><th>Departs</th><th>Capacity</th><th>Free now</th><th>Price/CBM</th><th>Status</th><th></th></tr></thead><tbody>
          ${containers.map((c) => `<tr>
            <td><span class="pill ${esc(c.mode)}">${c.mode === 'ship' ? 'sea' : esc(c.mode)}</span><br>${esc(c.code)}<br><span class="small muted">${esc(c.container_type)}</span></td>
            <td>${esc(c.origin)} → ${esc(c.destination)}</td><td>${esc(c.contact_name)}<br>${callLink(c.contact_phone)}</td><td>${fmtDate(c.departure_date)}</td>
            <td>${c.capacity_cbm} CBM<br><span class="small muted">${c.capacity_kg} kg</span></td>
            <td><b>${c.available_cbm} CBM</b><br><span class="small muted">${c.available_kg} kg · ${c.fill_pct}% full</span><br><span class="small muted">${c.booked_cbm} CBM booked by traders</span></td>
            <td>${inr(c.price_per_cbm)}</td><td><span class="pill ${c.status === 'open' ? 'approved' : ''}">${esc(c.status)}</span></td>
            <td><button class="secondary" data-edit="${c.id}">Edit</button></td></tr>`).join('')}</tbody></table>` : '<p class="empty">No containers yet. List your first partially filled container so traders can book the spare space.</p>'}</div>
        <div class="card"><h2>Bookings received</h2>${bks.length ? `<div class="table-wrap"><table><thead><tr><th>Trader</th><th>Container</th><th>Cargo</th><th>Space</th><th>Est. price</th><th></th></tr></thead><tbody>
          ${bks.map((b) => `<tr><td>${esc(b.trader_name)}<br><span class="small muted">${esc(b.trader_company || '')}</span><br>${callLink(b.trader_phone)}</td>
            <td>${esc(b.code)}<br><span class="small muted">${esc(b.origin)} → ${esc(b.destination)}</span></td><td>${esc(b.cargo_description)}</td>
            <td>${b.cbm} CBM · ${b.weight_kg} kg</td><td>${inr(b.amount_paise / 100)}</td>
            <td class="row"><button class="secondary" data-chat-trader="${b.trader_user_id}" data-container="${b.container_id}">Message</button><button class="ghost" data-cancel="${b.id}">Cancel</button></td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">No bookings yet.</p>'}</div>
      </div>`;
    document.getElementById('add').onclick = () => containerForm();
    $app.onclick = (e) => {
      const cancel = e.target.closest('[data-cancel]'); if (cancel) cancelBooking(cancel.dataset.cancel);
      const ed = e.target.closest('[data-edit]'); if (ed) containerForm(containers.find((c) => c.id === Number(ed.dataset.edit)));
      const ch = e.target.closest('[data-chat-trader]'); if (ch) startChat({ trader_id: Number(ch.dataset.chatTrader), container_id: Number(ch.dataset.container) });
    };
  }

  function containerForm(c) {
    const v = (k, d = '') => esc(c ? c[k] ?? d : d);
    const modes = (state.provider.modes || '').split(',');
    const m = modal(`
      <h2>${c ? 'Edit container' : 'List spare space'}</h2>
      <form id="cf" class="stack"><div class="fields">
        <label>Container / vehicle ID<input name="code" value="${v('code')}" required placeholder="e.g. MSKU1234567 or TN09AX4521"></label>
        <label>Mode<select name="mode">${modes.map((x) => `<option value="${x}" ${c?.mode === x ? 'selected' : ''}>${x === 'ship' ? 'Sea' : x}</option>`).join('')}</select></label>
        <label>Type<input name="container_type" value="${v('container_type')}" required list="ctypes" placeholder="20ft, 40ft HC, 32ft truck, ULD"></label>
        <datalist id="ctypes"><option>20ft</option><option>40ft</option><option>40ft HC</option><option>Reefer 20ft</option><option>32ft MXL truck</option><option>Rail wagon (BLCA)</option><option>Air ULD (LD3)</option></datalist>
        <label>Origin<input name="origin" value="${v('origin')}" required></label>
        <label>Destination<input name="destination" value="${v('destination')}" required></label>
        <label>Departure<input name="departure_date" type="date" value="${v('departure_date')}" min="${today()}" required></label>
        <label>Arrival (est.)<input name="arrival_date" type="date" value="${v('arrival_date')}"></label>
        <label>Total capacity (CBM)<input name="capacity_cbm" type="number" step="0.1" value="${v('capacity_cbm')}" required></label>
        <label>Total capacity (kg)<input name="capacity_kg" type="number" step="1" value="${v('capacity_kg')}" required></label>
        <label>Already filled (CBM)<input name="provider_used_cbm" type="number" step="0.1" value="${v('provider_used_cbm', 0)}"></label>
        <label>Already filled (kg)<input name="provider_used_kg" type="number" step="1" value="${v('provider_used_kg', 0)}"></label>
        <label>Price per CBM (₹)<input name="price_per_cbm" type="number" step="1" value="${v('price_per_cbm')}" required></label>
        ${c ? `<label>Status<select name="status">${['open', 'closed', 'departed'].map((s) => `<option ${c.status === s ? 'selected' : ''}>${s}</option>`).join('')}</select></label>` : ''}
        <label>Driver / contact name<input name="driver_name" value="${v('driver_name')}" maxlength="120" required></label>
        <label>Driver / contact phone<input name="driver_phone" value="${v('driver_phone')}" inputmode="tel" maxlength="20" required placeholder="10-digit mobile"></label>
        <label class="full">Cargo details<input name="cargo_details" value="${v('cargo_details')}" maxlength="500" placeholder="What is on board and what you can take, e.g. cartons only"></label>
        <label class="full">Notes for traders<input name="notes" value="${v('notes')}" placeholder="Cargo restrictions, cut-off time, CFS location"></label>
      </div>
      <p class="small muted">"Already filled" is space taken by your own or offline cargo. Online bookings are subtracted automatically. Registered traders can see the driver name and phone.</p>
      <p class="error"></p>
      <div class="row"><button type="submit">${c ? 'Save' : 'Publish'}</button><button type="button" class="secondary" data-close>Cancel</button></div></form>`);
    bindForm(m.querySelector('#cf'), async (d) => {
      if (c) await api(`/api/provider/containers/${c.id}`, { method: 'PATCH', body: d });
      else await api('/api/provider/containers', { body: d });
      m.remove(); toast(c ? 'Saved' : 'Published. Traders can see it now.'); render();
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
    $app.innerHTML = `
      <div class="stack narrow">
        <div class="card"><h1>Account</h1>
          <p><b>${esc(u.name)}</b>${u.company ? `<br>${esc(u.company)}` : ''}<br><span class="muted">${esc(u.email)}${u.phone ? ` · ${esc(u.phone)}` : ''} · ${esc(u.role)}</span></p>
          <button class="secondary" id="logout">Log out</button></div>
        <div class="card"><h2>Blocked users</h2>${blocks.length ? blocks.map((b) => `<div class="row spread"><span>${esc(b.name)}${b.company ? ` · ${esc(b.company)}` : ''}</span><button class="ghost" data-unblock="${b.id}">Unblock</button></div>`).join('') : '<p class="muted small">You have not blocked anyone.</p>'}</div>
        <div class="card"><h2>Help and legal</h2><p>${pageLink('/support', 'Support')} · ${pageLink('/privacy', 'Privacy policy')} · ${pageLink('/terms', 'Terms of use')}</p></div>
        ${u.role === 'admin' ? '' : `<div class="card"><h2>Delete account</h2><p class="small muted">Removes your profile, listings, bookings and messages for good.</p><button class="danger" id="del">Delete my account</button></div>`}
      </div>`;
    document.getElementById('logout').onclick = logout;
    $app.onclick = async (e) => {
      const b = e.target.closest('[data-unblock]'); if (!b) return;
      try { await api(`/api/blocks/${b.dataset.unblock}`, { method: 'DELETE' }); } catch (ex) { toast(ex.message); }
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
          : `<p class="empty small">No conversations yet. ${state.user.role === 'trader' ? 'Use “Message provider” on any container.' : 'Message a trader from your bookings list.'}</p>`}</div>
        <div class="pane">${cur ? `
          <div class="pane-head row spread"><div><a href="#/chat" class="small">← All</a> <b>${esc(other(cur))}</b>${cur.container_code ? `<div class="small muted">About container ${esc(cur.container_code)}</div>` : ''}</div>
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
  window.addEventListener('hashchange', render);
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
    if (location.hash === defaultHash()) return false; // on the first screen, Back leaves the app
    go(route().name === 'chat' && route().args.length ? '#/chat' : defaultHash());
    return true;
  });
  // Phones cut the live connection in the background, so catch up when the app is opened again.
  native?.onResume(() => {
    if (!state.user) return;
    state.socket?.connect();
    refreshUnread();
    if (['market', 'chat', 'bookings', 'provider'].includes(route().name) && !document.querySelector('.modal-bg') && !document.activeElement?.matches('input,textarea,select')) render();
  });
  const defaultHash = () => (state.user ? defaultRoute() : '#/');

  (async () => { showOnline(); state.token = (await native?.loadToken()) || null; await start(); })();
})();
