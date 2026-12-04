import { amountDue, formatYuan, FREE_ALLOWANCE_CENTS, MONTHLY_BUDGET_CENTS } from './purchase-math.js';
import { icon } from './icons.js';

const app = document.getElementById('purchaseApp');
const toastEl = document.getElementById('purchaseNotice');

const STATUS = {
  submitted: { label: '待发货', icon: 'clock' },
  shipped: { label: '已发货', icon: 'truck' },
  voided: { label: '已作废', icon: 'ban' },
};

const state = {
  actor: null,
  loaded: false,
  member: null, // { currentMonth, current, orders }
  cart: [],
  recipient: { name: '', phone: '', address: '' },
  recipientPrefilled: false,
  submitting: false,
  mgr: { month: null, data: null, members: [], filter: 'all', query: '', showAdd: false },
};

const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const yuan = cents => `¥${formatYuan(cents)}`;
const initial = name => esc(String(name ?? '?').trim().slice(0, 1) || '?');
const monthLabel = m => (m ? `${Number(m.slice(5, 7))}月` : '');
const fmtTime = iso => (iso ? new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso)) : '');
const chip = status => `<span class="chip ${status}">${icon(STATUS[status]?.icon ?? 'clock')}${STATUS[status]?.label ?? ''}</span>`;
const route = () => location.hash.slice(1).split('/').slice(1);
const go = hash => { if (location.hash !== hash) location.hash = hash; else render(); };

let toastTimer = null;
function toast(text, kind = 'ok') {
  clearTimeout(toastTimer);
  if (!text) { toastEl.hidden = true; return; }
  toastEl.className = `toast ${kind}`;
  toastEl.innerHTML = `${icon(kind === 'error' ? 'info' : 'check')}<span>${esc(text)}</span>`;
  toastEl.hidden = false;
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, kind === 'error' ? 5000 : 2800);
}

async function api(path, { method = 'GET', body } = {}) {
  const headers = { accept: 'application/json' };
  if (method !== 'GET') headers['x-requested-with'] = 'zhiborl';
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(path, { method, credentials: 'same-origin', cache: 'no-store', headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || data.error || `请求失败（${res.status}）`);
    Object.assign(err, { status: res.status, code: data.error, orderNo: data.orderNo });
    if (res.status === 401 && state.actor) { state.actor = null; setTimeout(render); }
    throw err;
  }
  return data;
}

function busy(btn, on) {
  if (!btn) return;
  btn.disabled = on;
  btn.style.opacity = on ? '.6' : '';
}

/* ---------------- Auth ---------------- */
function viewLogin() {
  app.innerHTML = `<div class="pv"><div class="card auth">
    <div class="auth-icon">${icon('bag')}</div>
    <h2>小班长内购</h2>
    <p>手机号登录 · 记录仅本人可见</p>
    <form id="fLogin">
      <label class="field">${icon('phone')}<span class="sr">手机号</span><input id="lPhone" type="tel" inputmode="numeric" maxlength="13" autocomplete="username" placeholder="手机号" required></label>
      <label class="field">${icon('lock')}<span class="sr">密码</span><input id="lPwd" type="password" autocomplete="current-password" placeholder="密码" required></label>
      <button class="btn block" id="lBtn">登录 ${icon('right')}</button>
    </form>
    <div class="alt"><a class="link-btn" href="api/purchase/manager/login">${icon('shield')}员工 WPS 登录</a></div>
  </div></div>`;
  document.getElementById('fLogin').addEventListener('submit', async e => {
    e.preventDefault();
    const btn = document.getElementById('lBtn');
    busy(btn, true);
    try {
      const res = await api('api/purchase/auth/login', { method: 'POST', body: { phone: document.getElementById('lPhone').value, password: document.getElementById('lPwd').value } });
      state.actor = res.actor;
      await loadMember();
      render();
    } catch (err) {
      toast(err.message, 'error');
      busy(btn, false);
    }
  });
}

function viewPassword({ forced }) {
  app.innerHTML = `<div class="pv">
    ${forced ? '' : `<button class="back" id="pwBack">${icon('left')}返回</button>`}
    <div class="card auth" style="margin-top:${forced ? '4vh' : '0'}">
      <div class="auth-icon">${icon('key')}</div>
      <h2>${forced ? '设置新密码' : '修改密码'}</h2>
      <p>${forced ? '首次登录需设置 · ' : ''}至少 6 位</p>
      <form id="fPwd">
        ${forced ? '' : `<label class="field">${icon('lock')}<span class="sr">当前密码</span><input id="pCur" type="password" autocomplete="current-password" placeholder="当前密码" required></label>`}
        <label class="field">${icon('key')}<span class="sr">新密码</span><input id="pNew1" type="password" minlength="6" maxlength="64" autocomplete="new-password" placeholder="新密码" required></label>
        <label class="field">${icon('check')}<span class="sr">确认新密码</span><input id="pNew2" type="password" minlength="6" maxlength="64" autocomplete="new-password" placeholder="再输一次" required></label>
        <button class="btn block" id="pBtn">${icon('check')}保存</button>
      </form>
      <div class="alt"><button class="link-btn" id="pOut">${icon('logout')}退出登录</button></div>
    </div></div>`;
  document.getElementById('pOut').addEventListener('click', logout);
  document.getElementById('pwBack')?.addEventListener('click', () => go('#purchase'));
  document.getElementById('fPwd').addEventListener('submit', async e => {
    e.preventDefault();
    const n1 = document.getElementById('pNew1').value;
    if (n1 !== document.getElementById('pNew2').value) return toast('两次输入不一致', 'error');
    const btn = document.getElementById('pBtn');
    busy(btn, true);
    try {
      const res = await api('api/purchase/auth/change-password', { method: 'POST', body: { currentPassword: document.getElementById('pCur')?.value, newPassword: n1 } });
      state.actor = res.actor;
      await loadMember();
      toast('密码已保存');
      go('#purchase');
    } catch (err) {
      toast(err.message, 'error');
      busy(btn, false);
    }
  });
}

async function logout() {
  try { await api('api/purchase/auth/logout', { method: 'POST', body: {} }); } catch { /* ignore */ }
  Object.assign(state, { actor: null, member: null, cart: [], recipientPrefilled: false });
  state.mgr.data = null;
  go('#purchase');
}

/* ---------------- Member ---------------- */
async function loadMember() {
  if (state.actor?.role !== 'member' || state.actor.mustChangePassword) return;
  state.member = await api('api/purchase/orders');
  const last = state.member.orders.find(o => o.status !== 'voided') ?? state.member.orders[0];
  if (!state.recipientPrefilled && last) {
    state.recipientPrefilled = true;
    try {
      const d = await api(`api/purchase/orders/${encodeURIComponent(last.orderNo)}`);
      state.recipient = { name: d.recipientName, phone: d.recipientPhone, address: d.recipientAddress };
    } catch { /* ignore */ }
  }
}

function whoBar(name, sub, actions) {
  return `<div class="who-bar"><span class="avatar">${initial(name)}</span><div class="meta"><b>${esc(name)}</b><small>${sub}</small></div>${actions}</div>`;
}

function cartTotals() {
  return state.cart.reduce((a, it) => ({ qty: a.qty + it.quantity, cents: a.cents + it.cents * it.quantity }), { qty: 0, cents: 0 });
}

function budgetHtml(totalCents, month) {
  const due = amountDue(totalCents);
  const scale = Math.max(totalCents, Math.round(FREE_ALLOWANCE_CENTS * 1.25));
  const pct = Math.min(100, (totalCents / scale) * 100);
  const freePct = (FREE_ALLOWANCE_CENTS / scale) * 100;
  const budgetPct = (MONTHLY_BUDGET_CENTS / scale) * 100;
  const over = totalCents > FREE_ALLOWANCE_CENTS;
  return `<div class="card budget" id="budget">
    <div class="budget-top">
      <div><div class="lbl">${icon('wallet')}${monthLabel(month)}额度 ${yuan(MONTHLY_BUDGET_CENTS)}</div><div class="amt num">${yuan(totalCents)}</div></div>
      <div class="due ${due ? '' : 'zero'}"><div class="lbl" style="justify-content:flex-end">补差</div><div class="amt num">${due ? yuan(due) : '免补'}</div></div>
    </div>
    <div class="bar"><div class="fill ${over ? 'over' : ''}" style="width:${pct}%;--split:${over ? (freePct / pct) * 100 : 100}%"></div><span class="mark" style="left:${budgetPct}%"></span><span class="mark" style="left:${freePct}%;opacity:.45"></span></div>
    <div class="bar-legend num"><span>¥0</span><span>¥210 内免补 · 超出 ×80%</span></div>
  </div>`;
}

function orderRow(o, href) {
  return `<a class="row order" href="${href}">
    <span class="thumb">${icon('receipt')}</span>
    <span class="t"><b class="mono">${esc(o.orderNo)}</b><small>${monthLabel(o.orderMonth)} · ${o.totalQuantity}件 · ${esc(o.firstItemName)}${o.itemCount > 1 ? ' 等' : ''}</small></span>
    <span class="r"><b class="num">${yuan(o.orderTotalCents)}</b>${chip(o.status)}</span>
    ${icon('right')}
  </a>`;
}

function viewMemberHome() {
  const m = state.member;
  const current = m?.current;
  const history = (m?.orders ?? []).filter(o => o.orderNo !== current?.orderNo);
  const cart = cartTotals();
  const total = current ? current.orderTotalCents : cart.cents;

  app.innerHTML = `<div class="pv">
    ${whoBar(state.actor.nickname, `<span class="mono">${esc(state.actor.maskedPhone)}</span>`,
      `<a class="icon-btn" href="#purchase/password" aria-label="修改密码">${icon('key')}</a><button class="icon-btn" id="mOut" aria-label="退出">${icon('logout')}</button>`)}
    <div id="budgetSlot">${budgetHtml(total, m?.currentMonth)}</div>
    ${current ? `
      <a class="card locked" href="#purchase/order/${esc(current.orderNo)}">
        <span class="big-ic">${icon('receipt')}</span>
        <span class="t"><b class="mono">${esc(current.orderNo)}</b><small>本月已申请 · ${current.totalQuantity}件</small></span>
        ${chip(current.status)}${icon('right')}
      </a>` : `
      <div class="sec"><h3>${icon('search')}选品</h3><span class="count">仅在售商品</span></div>
      <div class="search">
        <label class="field">${icon('search')}<span class="sr">搜索商品</span><input id="q" type="search" placeholder="品名 / 编码" autocomplete="off" enterkeyhint="search"></label>
        <div class="card results" id="results" hidden></div>
      </div>
      <div class="card" id="cart" style="margin-top:10px"></div>
      <div class="sec"><h3>${icon('pin')}收货</h3></div>
      <div class="card addr">
        <div class="two">
          <label class="field">${icon('user')}<span class="sr">收货人</span><input id="rName" maxlength="64" autocomplete="name" placeholder="收货人" value="${esc(state.recipient.name)}"></label>
          <label class="field">${icon('phone')}<span class="sr">联系电话</span><input id="rPhone" type="tel" maxlength="20" autocomplete="tel" placeholder="联系电话" value="${esc(state.recipient.phone)}"></label>
        </div>
        <label class="field ta">${icon('pin')}<span class="sr">详细地址</span><textarea id="rAddr" rows="2" maxlength="500" autocomplete="street-address" placeholder="省市区 + 详细地址">${esc(state.recipient.address)}</textarea></label>
      </div>
      <div class="dock" id="dock"></div>`}
    <div class="sec"><h3>${icon('receipt')}我的申请</h3><span class="count">${history.length + (current ? 1 : 0)}</span></div>
    <div class="card list inset">${history.length ? history.map(o => orderRow(o, `#purchase/order/${encodeURIComponent(o.orderNo)}`)).join('') : `<div class="empty">${icon('receipt')}${current ? '暂无往期申请' : '还没有申请'}</div>`}</div>
  </div>`;

  document.getElementById('mOut').addEventListener('click', logout);
  if (current) return;

  const refresh = () => {
    const c = cartTotals();
    document.getElementById('budgetSlot').innerHTML = budgetHtml(c.cents, m?.currentMonth);
    const cartEl = document.getElementById('cart');
    cartEl.innerHTML = state.cart.length ? state.cart.map((it, i) => `
      <div class="cart-row">
        <span class="t"><b>${esc(it.name)}</b><small class="num">${yuan(it.cents)} · <span class="mono">${esc(it.code)}</span></small></span>
        <span class="ctl">
          <span class="stepper">
            <button type="button" data-a="${it.quantity > 1 ? 'dec' : 'del'}" data-i="${i}" aria-label="${it.quantity > 1 ? '减少' : '移除'}">${icon(it.quantity > 1 ? 'minus' : 'trash')}</button>
            <input type="number" inputmode="numeric" min="1" max="99" value="${it.quantity}" data-i="${i}" aria-label="数量">
            <button type="button" data-a="inc" data-i="${i}" aria-label="增加">${icon('plus')}</button>
          </span>
          <b class="sub num">${yuan(it.cents * it.quantity)}</b>
        </span>
      </div>`).join('') : `<div class="empty">${icon('bag')}搜索并添加商品</div>`;
    cartEl.querySelectorAll('button[data-a]').forEach(b => b.addEventListener('click', () => {
      const it = state.cart[Number(b.dataset.i)];
      if (b.dataset.a === 'inc') it.quantity = Math.min(99, it.quantity + 1);
      if (b.dataset.a === 'dec') it.quantity = Math.max(1, it.quantity - 1);
      if (b.dataset.a === 'del') state.cart.splice(Number(b.dataset.i), 1);
      refresh();
    }));
    cartEl.querySelectorAll('input[data-i]').forEach(inp => inp.addEventListener('change', () => {
      state.cart[Number(inp.dataset.i)].quantity = Math.min(99, Math.max(1, Math.trunc(Number(inp.value) || 1)));
      refresh();
    }));
    const due = amountDue(c.cents);
    document.getElementById('dock').innerHTML = `
      <span class="t"><b class="num">${yuan(c.cents)}</b><small class="num">${c.qty}件 · ${due ? `补差 ${yuan(due)}` : '免补差'}</small></span>
      <button class="btn" id="submit" ${state.cart.length && !state.submitting ? '' : 'disabled'}>${icon('check')}提交申请</button>`;
    document.getElementById('submit').addEventListener('click', submit);
  };

  for (const [id, key] of [['rName', 'name'], ['rPhone', 'phone'], ['rAddr', 'address']]) {
    document.getElementById(id).addEventListener('input', e => { state.recipient[key] = e.target.value; });
  }

  const q = document.getElementById('q');
  const results = document.getElementById('results');
  let timer = null;
  let seq = 0;
  const closeResults = () => { results.hidden = true; };
  q.addEventListener('input', () => {
    clearTimeout(timer);
    const text = q.value.trim();
    if (!text) return closeResults();
    timer = setTimeout(async () => {
      const mine = ++seq;
      try {
        const { items } = await api(`api/purchase/products?q=${encodeURIComponent(text)}`);
        if (mine !== seq) return;
        results.hidden = false;
        results.innerHTML = items.length ? items.map((p, i) => {
          const inCart = state.cart.some(c => c.code === p.code);
          return `<button type="button" class="res${inCart ? ' in' : ''}" data-i="${i}">
            <span class="t"><b>${esc(p.name)}</b><small class="mono">${esc(p.code)}</small></span>
            <span class="p num">${yuan(p.cents)}</span><span class="add">${icon(inCart ? 'check' : 'plus')}</span>
          </button>`;
        }).join('') : `<div class="empty">${icon('search')}没有匹配的在售商品</div>`;
        results.querySelectorAll('.res').forEach(b => b.addEventListener('click', () => {
          const p = items[Number(b.dataset.i)];
          const hit = state.cart.find(c => c.code === p.code);
          if (hit) hit.quantity = Math.min(99, hit.quantity + 1);
          else state.cart.push({ code: p.code, name: p.name, cents: p.cents, quantity: 1 });
          q.value = '';
          closeResults();
          refresh();
        }));
      } catch (err) {
        toast(err.message, 'error');
      }
    }, 200);
  });

  async function submit() {
    const btn = document.getElementById('submit');
    if (!state.recipient.name.trim() || !state.recipient.phone.trim() || !state.recipient.address.trim()) {
      toast('请填写收货人、电话和地址', 'error');
      document.getElementById(!state.recipient.name.trim() ? 'rName' : !state.recipient.phone.trim() ? 'rPhone' : 'rAddr').focus();
      return;
    }
    if (!confirm(`提交 ${cartTotals().qty} 件、${yuan(cartTotals().cents)}？\n每月仅限一单，提交后不能修改。`)) return;
    state.submitting = true;
    busy(btn, true);
    try {
      const res = await api('api/purchase/orders', {
        method: 'POST',
        body: {
          items: state.cart.map(c => ({ code: c.code, quantity: c.quantity })),
          recipientName: state.recipient.name.trim(),
          recipientPhone: state.recipient.phone.trim(),
          recipientAddress: state.recipient.address.trim(),
        },
      });
      state.cart = [];
      await loadMember();
      toast(`已提交 ${res.orderNo}`);
      go(`#purchase/order/${res.orderNo}`);
    } catch (err) {
      toast(err.message, 'error');
      if (err.code === 'ORDER_EXISTS') { await loadMember(); render(); }
    } finally {
      state.submitting = false;
      busy(document.getElementById('submit'), false);
    }
  }

  refresh();
}

/* ---------------- Order detail (shared) ---------------- */
function stepsHtml(status) {
  if (status === 'voided') {
    return `<div class="steps"><span class="step done"><span class="ic">${icon('check')}</span>已提交</span><span class="step-line"></span><span class="step void"><span class="ic">${icon('ban')}</span>已作废</span></div>`;
  }
  const shipped = status === 'shipped';
  return `<div class="steps">
    <span class="step done"><span class="ic">${icon('check')}</span>已提交</span>
    <span class="step-line ${shipped ? 'done' : ''}"></span>
    <span class="step ${shipped ? 'done' : ''}"><span class="ic">${icon('truck')}</span>已发货</span>
  </div>`;
}

function orderDetailHtml(o, { manager = false } = {}) {
  return `
    <button class="back" id="oBack">${icon('left')}返回</button>
    <div class="card order-head">
      <div class="no"><b>${esc(o.orderNo)}</b>${chip(o.status)}</div>
      ${stepsHtml(o.status)}
      <div class="totals">
        <div class="tot"><small>${icon('package')}${o.totalQuantity}件 · ${monthLabel(o.orderMonth)}</small><b class="num">${yuan(o.orderTotalCents)}</b></div>
        <div class="tot hl"><small>${icon('wallet')}补差</small><b class="num">${o.status === 'voided' ? '—' : o.dueCents ? yuan(o.dueCents) : '免补'}</b></div>
      </div>
      <small style="color:var(--muted);display:flex;align-items:center;gap:6px">${icon('clock')}${esc(fmtTime(o.createdAt))} 提交${o.shippedAt ? ` · ${esc(fmtTime(o.shippedAt))} 发货` : ''}</small>
    </div>
    ${o.note ? `<div class="note">${icon('info')}<span>${esc(o.note)}</span></div>` : ''}
    <div class="sec"><h3>${icon('package')}商品</h3><span class="count">${o.items.length}款</span></div>
    <div class="card list">${o.items.map(it => `
      <div class="row"><span class="thumb">${icon('package')}</span>
        <span class="t"><b>${esc(it.name)}</b><small class="num"><span class="mono">${esc(it.code)}</span> · ${yuan(it.unitPriceCents)} × ${it.quantity}</small></span>
        <span class="r"><b class="num">${yuan(it.subtotalCents)}</b></span></div>`).join('')}</div>
    <div class="sec"><h3>${icon('pin')}收货</h3>${manager ? `<button class="icon-btn ghost" id="copyAddr" aria-label="复制收货信息">${icon('copy')}</button>` : ''}</div>
    <div class="card">
      <div class="kv">${icon('user')}<span class="t">${esc(o.recipientName)} · <span class="num">${esc(o.recipientPhone)}</span></span></div>
      <div class="kv">${icon('pin')}<span class="t">${esc(o.recipientAddress)}</span></div>
    </div>`;
}

async function viewMemberOrder(orderNo) {
  app.innerHTML = `<div class="pv"><div class="empty">${icon('refresh')}加载中</div></div>`;
  try {
    const o = await api(`api/purchase/orders/${encodeURIComponent(orderNo)}`);
    app.innerHTML = `<div class="pv">${orderDetailHtml(o)}</div>`;
    document.getElementById('oBack').addEventListener('click', () => go('#purchase'));
  } catch (err) {
    app.innerHTML = `<div class="pv"><button class="back" id="oBack">${icon('left')}返回</button><div class="card empty">${icon('receipt')}${esc(err.message)}</div></div>`;
    document.getElementById('oBack').addEventListener('click', () => go('#purchase'));
  }
}

/* ---------------- Manager ---------------- */
function shiftMonth(m, delta) {
  const [y, mo] = m.split('-').map(Number);
  const d = new Date(y, mo - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

async function loadManager() {
  const [data, members] = await Promise.all([
    api(`api/purchase/manager/dashboard${state.mgr.month ? `?month=${state.mgr.month}` : ''}`),
    api('api/purchase/manager/members'),
  ]);
  state.mgr.data = data;
  state.mgr.month = data.month;
  state.mgr.members = members.items ?? [];
}

function managerShell(tabName, body) {
  const a = state.actor;
  const catalog = state.mgr.data?.catalog;
  return `<div class="pv wide">
    ${whoBar(a.userName, (a.departments ?? []).map(d => `<span class="chip accent" style="padding:1px 8px;font-size:11.5px">${esc(d)}</span>`).join(' '),
      `<button class="icon-btn" id="gSync" title="同步在售商品${catalog ? `（${catalog.count}款）` : ''}" aria-label="同步在售商品">${icon('refresh')}</button><button class="icon-btn" id="gOut" aria-label="退出">${icon('logout')}</button>`)}
    <div class="seg full" style="--n:2;margin-bottom:14px">
      <button class="${tabName === 'orders' ? 'on' : ''}" data-go="#purchase">${icon('receipt')}申请</button>
      <button class="${tabName === 'members' ? 'on' : ''}" data-go="#purchase/members">${icon('users')}小班长 <span class="num" style="opacity:.6">${state.mgr.members.length}</span></button>
    </div>
    ${body}
  </div>`;
}

function bindManagerShell() {
  document.getElementById('gOut').addEventListener('click', logout);
  app.querySelectorAll('[data-go]').forEach(b => b.addEventListener('click', () => go(b.dataset.go)));
  document.getElementById('gSync').addEventListener('click', async e => {
    const btn = e.currentTarget;
    busy(btn, true);
    try {
      const res = await api('api/purchase/manager/sync-products', { method: 'POST', body: {} });
      if (res.status !== 'ok') throw new Error(res.error || '同步失败');
      await loadManager();
      toast(`在售商品 ${res.count} 款`);
      render();
    } catch (err) {
      toast(err.message, 'error');
      busy(btn, false);
    }
  });
}

function viewManagerOrders() {
  const d = state.mgr.data;
  const t = d.totals;
  const counts = { all: d.orders.length, submitted: 0, shipped: 0, voided: 0 };
  d.orders.forEach(o => { counts[o.status] += 1; });
  const q = state.mgr.query.trim().toLowerCase();
  const list = d.orders.filter(o => (state.mgr.filter === 'all' || o.status === state.mgr.filter) &&
    (!q || o.memberNickname.toLowerCase().includes(q) || o.orderNo.toLowerCase().includes(q)));
  const filters = [['all', '全部', 'receipt'], ['submitted', '待发货', 'clock'], ['shipped', '已发货', 'truck'], ['voided', '作废', 'ban']];

  app.innerHTML = managerShell('orders', `
    <div class="toolbar">
      <span class="month-pick"><button class="icon-btn" id="mPrev" aria-label="上个月">${icon('left')}</button><b class="num">${d.month.replace('-', '.')}</b><button class="icon-btn" id="mNext" aria-label="下个月">${icon('right')}</button></span>
      <span class="grow"></span>
      <a class="btn line sm" href="api/purchase/manager/orders.csv?month=${d.month}">${icon('download')}导出</a>
    </div>
    <div class="kpis">
      <div class="kpi"><small>${icon('receipt')}申请</small><b class="num">${t.orderCount}</b></div>
      <div class="kpi"><small>${icon('package')}件数</small><b class="num">${t.totalQuantity}</b></div>
      <div class="kpi"><small>${icon('wallet')}金额</small><b class="num">${yuan(t.totalCents)}</b></div>
      <div class="kpi hl"><small>${icon('wallet')}补差合计</small><b class="num">${yuan(t.dueCents)}</b></div>
    </div>
    <div class="toolbar" style="margin-bottom:10px">
      <div class="seg filters">${filters.map(([k, l, ic]) => `<button class="${state.mgr.filter === k ? 'on' : ''}" data-f="${k}">${icon(ic)}${l} <span class="num" style="opacity:.55">${counts[k]}</span></button>`).join('')}</div>
      <span class="grow"></span>
      <label class="field find" style="min-width:200px;flex:1;max-width:280px">${icon('search')}<span class="sr">搜索</span><input id="mq" type="search" placeholder="昵称 / 单号" value="${esc(state.mgr.query)}" style="min-height:42px"></label>
    </div>
    <div class="card list inset">${list.length ? list.map(o => `
      <a class="row order" href="#purchase/order/${esc(o.orderNo)}">
        <span class="avatar">${initial(o.memberNickname)}</span>
        <span class="t"><b>${esc(o.memberNickname)}</b><small><span class="mono">${esc(o.orderNo)}</span> · ${o.totalQuantity}件 · ${o.status === 'voided' ? '—' : o.dueCents ? `补 ${yuan(o.dueCents)}` : '免补'}</small></span>
        <span class="r"><b class="num">${yuan(o.orderTotalCents)}</b>${chip(o.status)}</span>
        ${icon('right')}
      </a>`).join('') : `<div class="empty">${icon('receipt')}暂无申请</div>`}</div>
    ${d.pendingMembers.length ? `<div class="pending">${icon('clock')}未提交 ${d.pendingMembers.map(m => `<span class="chip">${esc(m.nickname)}</span>`).join('')}</div>` : ''}
  `);
  bindManagerShell();
  const changeMonth = async delta => {
    state.mgr.month = shiftMonth(d.month, delta);
    try { await loadManager(); render(); } catch (err) { toast(err.message, 'error'); }
  };
  document.getElementById('mPrev').addEventListener('click', () => changeMonth(-1));
  document.getElementById('mNext').addEventListener('click', () => changeMonth(1));
  app.querySelectorAll('[data-f]').forEach(b => b.addEventListener('click', () => { state.mgr.filter = b.dataset.f; render(); }));
  const mq = document.getElementById('mq');
  mq.addEventListener('input', () => {
    state.mgr.query = mq.value;
    const pos = mq.selectionStart;
    render();
    const again = document.getElementById('mq');
    again.focus();
    again.setSelectionRange(pos, pos);
  });
}

async function viewManagerOrder(orderNo) {
  app.innerHTML = `<div class="pv wide"><div class="empty">${icon('refresh')}加载中</div></div>`;
  let o;
  try {
    o = await api(`api/purchase/manager/orders/${encodeURIComponent(orderNo)}`);
  } catch (err) {
    app.innerHTML = `<div class="pv"><button class="back" id="oBack">${icon('left')}返回</button><div class="card empty">${icon('receipt')}${esc(err.message)}</div></div>`;
    document.getElementById('oBack').addEventListener('click', () => go('#purchase'));
    return;
  }
  let pick = o.status;
  const mem = o.member;
  app.innerHTML = `<div class="pv">
    ${orderDetailHtml(o, { manager: true })}
    ${mem ? `<div class="sec"><h3>${icon('user')}小班长</h3></div>
    <div class="card">
      <div class="kv"><span class="avatar" style="width:30px;height:30px;font-size:13px">${initial(mem.nickname)}</span><span class="t"><b>${esc(mem.nickname)}</b></span></div>
      <div class="kv">${icon('wechat')}<span class="t mono">${esc(mem.wechat)}</span></div>
      <div class="kv">${icon('phone')}<span class="t num">${esc(mem.phone)}</span></div>
    </div>` : ''}
    <div class="sec"><h3>${icon('edit')}处理</h3>${o.updatedBy ? `<span class="count">${esc(o.updatedBy)}</span>` : ''}</div>
    <div class="card" style="padding:14px;display:grid;gap:12px">
      <div class="status-pick">${Object.entries(STATUS).map(([k, v]) => `<button type="button" class="${k}${pick === k ? ' on' : ''}" data-s="${k}">${icon(v.icon)}${v.label}</button>`).join('')}</div>
      <label class="field">${icon('edit')}<span class="sr">备注</span><input id="oNote" maxlength="200" placeholder="备注 / 快递单号（小班长可见）" value="${esc(o.note)}"></label>
      <button class="btn block" id="oSave">${icon('check')}保存</button>
    </div>
  </div>`;
  document.getElementById('oBack').addEventListener('click', () => go('#purchase'));
  document.getElementById('copyAddr').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(`${o.recipientName} ${o.recipientPhone} ${o.recipientAddress}`); toast('已复制'); } catch { toast('复制失败，请长按选择', 'error'); }
  });
  app.querySelectorAll('[data-s]').forEach(b => b.addEventListener('click', () => {
    pick = b.dataset.s;
    app.querySelectorAll('[data-s]').forEach(x => x.classList.toggle('on', x.dataset.s === pick));
  }));
  document.getElementById('oSave').addEventListener('click', async e => {
    if (pick === 'voided' && o.status !== 'voided' && !confirm('作废后该小班长本月可重新申请，确定？')) return;
    busy(e.currentTarget, true);
    try {
      await api('api/purchase/manager/orders/update', { method: 'POST', body: { orderNo: o.orderNo, status: pick, note: document.getElementById('oNote').value } });
      await loadManager();
      toast('已保存');
      viewManagerOrder(o.orderNo);
    } catch (err) {
      toast(err.message, 'error');
      busy(e.currentTarget, false);
    }
  });
}

function viewManagerMembers() {
  const list = state.mgr.members;
  const catalog = state.mgr.data?.catalog;
  app.innerHTML = managerShell('members', `
    <div class="toolbar" style="margin-bottom:10px">
      <span class="chip">${icon('package')}在售 <span class="num">${catalog?.count ?? 0}</span> 款${catalog?.lastSuccessAt ? ` · ${esc(fmtTime(catalog.lastSuccessAt))}` : ''}</span>
      <span class="grow"></span>
      <button class="btn sm ${state.mgr.showAdd ? 'soft' : ''}" id="addToggle">${icon(state.mgr.showAdd ? 'x' : 'plus')}${state.mgr.showAdd ? '取消' : '新增'}</button>
    </div>
    ${state.mgr.showAdd ? `<form class="card mem-form" id="fAdd">
      <label class="field">${icon('user')}<span class="sr">昵称</span><input id="aName" maxlength="64" placeholder="昵称" required></label>
      <label class="field">${icon('wechat')}<span class="sr">微信号</span><input id="aWx" maxlength="128" placeholder="微信号" required></label>
      <label class="field">${icon('phone')}<span class="sr">手机号</span><input id="aPhone" type="tel" inputmode="numeric" maxlength="13" placeholder="手机号（登录账号）" required></label>
      <button class="btn">${icon('check')}添加</button>
    </form>` : ''}
    <div class="card list inset">${list.length ? list.map(m => `
      <div class="row">
        <span class="avatar" style="${m.enabled ? '' : 'background:var(--sunken);color:var(--faint)'}">${initial(m.nickname)}</span>
        <span class="t"><b>${esc(m.nickname)}</b><small><span class="mono">${esc(m.wechat)}</span> · <span class="num">${esc(m.phone)}</span></small></span>
        ${!m.enabled ? `<span class="chip voided">${icon('power')}停用</span>` : m.mustChangePassword ? `<span class="chip submitted">${icon('key')}待改密</span>` : `<span class="chip shipped">${icon('check')}正常</span>`}
        <button class="icon-btn ghost" data-reset="${esc(m.id)}" data-name="${esc(m.nickname)}" title="重置为初始密码" aria-label="重置密码">${icon('key')}</button>
        <button class="icon-btn ghost ${m.enabled ? 'danger' : ''}" data-toggle="${esc(m.id)}" data-on="${m.enabled ? '0' : '1'}" title="${m.enabled ? '停用' : '启用'}" aria-label="${m.enabled ? '停用' : '启用'}">${icon('power')}</button>
      </div>`).join('') : `<div class="empty">${icon('users')}暂无小班长</div>`}</div>
  `);
  bindManagerShell();
  document.getElementById('addToggle').addEventListener('click', () => { state.mgr.showAdd = !state.mgr.showAdd; render(); });
  document.getElementById('fAdd')?.addEventListener('submit', async e => {
    e.preventDefault();
    try {
      await api('api/purchase/manager/members', { method: 'POST', body: { nickname: document.getElementById('aName').value, wechat: document.getElementById('aWx').value, phone: document.getElementById('aPhone').value } });
      state.mgr.showAdd = false;
      await loadManager();
      toast('已添加，首次登录需改密');
      render();
    } catch (err) { toast(err.message, 'error'); }
  });
  app.querySelectorAll('[data-reset]').forEach(b => b.addEventListener('click', async () => {
    if (!confirm(`将「${b.dataset.name}」重置为初始密码？`)) return;
    try {
      await api('api/purchase/manager/members/reset-password', { method: 'POST', body: { memberId: b.dataset.reset } });
      await loadManager();
      toast('已重置');
      render();
    } catch (err) { toast(err.message, 'error'); }
  }));
  app.querySelectorAll('[data-toggle]').forEach(b => b.addEventListener('click', async () => {
    const enabled = b.dataset.on === '1';
    if (!enabled && !confirm('停用后该小班长无法登录，确定？')) return;
    try {
      await api('api/purchase/manager/members/status', { method: 'POST', body: { memberId: b.dataset.toggle, enabled } });
      await loadManager();
      toast(enabled ? '已启用' : '已停用');
      render();
    } catch (err) { toast(err.message, 'error'); }
  }));
}

/* ---------------- Router ---------------- */
function render() {
  if (!location.hash.startsWith('#purchase')) return;
  if (!state.loaded) return;
  const [section, arg] = route();
  if (section === 'denied' || section === 'auth-error') {
    toast(section === 'denied' ? '仅品牌部、IT 小组可进入管理' : 'WPS 登录未完成，请重试', 'error');
    history.replaceState(null, '', '#purchase');
    return render();
  }
  const a = state.actor;
  if (!a) return viewLogin();
  if (a.role === 'member') {
    if (a.mustChangePassword) return viewPassword({ forced: true });
    if (section === 'password') return viewPassword({ forced: false });
    if (section === 'order' && arg) return viewMemberOrder(decodeURIComponent(arg));
    return viewMemberHome();
  }
  if (a.role === 'manager') {
    if (!state.mgr.data) return void loadManager().then(render).catch(err => toast(err.message, 'error'));
    if (section === 'order' && arg) return viewManagerOrder(decodeURIComponent(arg));
    if (section === 'members') return viewManagerMembers();
    return viewManagerOrders();
  }
  return viewLogin();
}

window.addEventListener('hashchange', render);
document.addEventListener('click', e => {
  const results = document.getElementById('results');
  if (results && !e.target.closest?.('.search')) results.hidden = true;
});

(async function boot() {
  try {
    const session = await api('api/purchase/session');
    state.actor = session.actor;
    if (state.actor?.role === 'member') await loadMember();
    if (state.actor?.role === 'manager') await loadManager();
  } catch (err) {
    toast(err.message, 'error');
  }
  state.loaded = true;
  render();
})();
