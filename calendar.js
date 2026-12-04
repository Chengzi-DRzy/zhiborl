// 排班由服务器从 WPS 多维表自动同步到 MongoDB，页面通过 /api/schedule 读取。
import { icon, mountIcons } from './icons.js';

mountIcons();

const $ = id => document.getElementById(id);
const zh = ['日', '一', '二', '三', '四', '五', '六'];
const SLOT_ICON = { 早场: 'sun', 中午场: 'noon', 晚场: 'moon' };
const SLOT_SHORT = { 早场: '早', 中午场: '午', 晚场: '晚' };
const safe = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const todayText = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const today = () => new Date(`${todayText()}T12:00:00`);
const firstOfMonth = d => new Date(d.getFullYear(), d.getMonth(), 1);

let days = [];
let byDate = new Map();
let month = firstOfMonth(today());
let week = today();
let selectedDate = todayText();
let summaryKind = null;

const monthKey = () => `${month.getFullYear()}-${String(month.getMonth() + 1).padStart(2, '0')}-`;
const monthDays = () => days.filter(d => d.date.startsWith(monthKey()));

function slotsHtml(slots) {
  return `<div class="slots">${slots.map(s => `
    <div class="slot">
      <span class="ic" title="${safe(s.slot)}">${icon(SLOT_ICON[s.slot] ?? 'live')}</span>
      <span class="lbl">${safe(SLOT_SHORT[s.slot] ?? s.slot)}</span>
      <span class="who">
        <span class="host">${icon('mic')}${safe(s.host)}</span>
        ${s.assist ? `<span class="assist">${safe(s.assist)}</span>` : ''}
      </span>
    </div>`).join('')}</div>`;
}

function detailHtml(date) {
  const d = byDate.get(date);
  const day = new Date(`${date}T12:00:00`);
  const lines = [
    d?.new ? `<div class="info-line new"><span class="ic">${icon('sparkle')}</span><p>${safe(d.new)}</p></div>` : '',
    d?.event ? `<div class="info-line event"><span class="ic">${icon('flag')}</span><p>${safe(d.event)}</p></div>` : '',
  ].join('');
  const body = lines + (d?.slots?.length ? slotsHtml(d.slots) : '');
  return `<h2>${day.getMonth() + 1}月${day.getDate()}日<small>周${zh[day.getDay()]}</small></h2>${body || `<div class="empty">${icon('calendar')}暂无安排</div>`}`;
}

function selectDate(date, scroll = false) {
  selectedDate = date;
  $('dayDetail').innerHTML = detailHtml(date);
  document.querySelectorAll('.day[data-date]').forEach(button => {
    const active = button.dataset.date === date;
    button.classList.toggle('selected', active);
    button.setAttribute('aria-pressed', String(active));
  });
  if (scroll && matchMedia('(max-width: 900px)').matches) $('dayDetail').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function renderMonth() {
  const year = month.getFullYear();
  const m = month.getMonth();
  const count = new Date(year, m + 1, 0).getDate();
  const todayStr = todayText();
  $('monthTitle').textContent = `${year}年${m + 1}月`;
  if (!selectedDate.startsWith(monthKey())) selectedDate = fmt(new Date(year, m, 1));
  const lead = new Date(year, m, 1).getDay();
  $('calendar').innerHTML =
    zh.map((x, i) => `<div class="dow ${i === 0 || i === 6 ? 'we' : ''}">${x}</div>`).join('') +
    Array.from({ length: lead }, () => '<div class="day pad" aria-hidden="true"></div>').join('') +
    Array.from({ length: count }, (_, i) => {
      const n = i + 1;
      const date = fmt(new Date(year, m, n));
      const d = byDate.get(date);
      const label = [d?.new && '上新', d?.event && '活动', d?.slots?.length && `${d.slots.length}场直播`].filter(Boolean).join('、') || '无安排';
      return `<button type="button" class="day${date === todayStr ? ' today' : ''}" data-date="${date}" aria-label="${m + 1}月${n}日 ${label}" aria-pressed="false">
        <span class="n">${n}</span>
        ${d?.new ? `<span class="tag new" title="${safe(d.new)}">${icon('sparkle')}<span>${safe(d.new)}</span></span>` : ''}
        ${d?.event ? `<span class="tag event" title="${safe(d.event)}">${icon('flag')}<span>${safe(d.event)}</span></span>` : ''}
        ${d?.slots?.length ? `<span class="tag live">${icon('live')}<span>${d.slots.length}场</span></span>` : ''}
        <span class="dots" aria-hidden="true">${d?.new ? '<i class="new"></i>' : ''}${d?.event ? '<i class="event"></i>' : ''}${d?.slots?.length ? '<i class="live"></i>' : ''}</span>
      </button>`;
    }).join('');
  $('calendar').querySelectorAll('button[data-date]').forEach(button => button.addEventListener('click', () => selectDate(button.dataset.date, true)));
  selectDate(selectedDate);
  updateSummary();
}

function updateSummary() {
  const current = monthDays();
  $('heroNew').textContent = current.filter(d => d.new).length;
  $('heroEvents').textContent = current.filter(d => d.event).length;
  $('heroLive').textContent = current.reduce((n, d) => n + (d.slots?.length ?? 0), 0);
  renderSummary();
}

function renderSummary() {
  const panel = $('summaryPanel');
  document.querySelectorAll('[data-summary]').forEach(c => c.setAttribute('aria-pressed', String(c.dataset.summary === summaryKind)));
  if (!summaryKind) { panel.hidden = true; return; }
  const entries = monthDays().filter(d => (summaryKind === 'new' ? d.new : d.event));
  panel.hidden = false;
  panel.innerHTML = entries.map(d => {
    const day = new Date(`${d.date}T12:00:00`);
    return `<button type="button" data-summary-date="${d.date}">
      <span class="d"><b class="num">${day.getDate()}</b><small>周${zh[day.getDay()]}</small></span>
      <span class="t">${safe(summaryKind === 'new' ? d.new : d.event)}</span>${icon('right')}
    </button>`;
  }).join('') || `<div class="empty">${icon(summaryKind === 'new' ? 'sparkle' : 'flag')}本月暂无</div>`;
  panel.querySelectorAll('[data-summary-date]').forEach(b => b.addEventListener('click', () => {
    selectDate(b.dataset.summaryDate);
    $('dayDetail').scrollIntoView({ behavior: 'smooth', block: 'center' });
  }));
}

function monday(date) { const d = new Date(date); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return d; }

function renderWeek() {
  const start = monday(week);
  const end = new Date(start); end.setDate(end.getDate() + 6);
  $('weekTitle').textContent = `${start.getMonth() + 1}.${start.getDate()} – ${end.getMonth() + 1}.${end.getDate()}`;
  const todayStr = todayText();
  $('weekList').innerHTML = Array.from({ length: 7 }, (_, i) => {
    const date = new Date(start); date.setDate(date.getDate() + i);
    const key = fmt(date);
    const d = byDate.get(key);
    const tags = [
      d?.new ? `<span class="tag new">${icon('sparkle')}<span>${safe(d.new)}</span></span>` : '',
      d?.event ? `<span class="tag event">${icon('flag')}<span>${safe(d.event)}</span></span>` : '',
    ].join('');
    return `<article class="card wday${key === todayStr ? ' today' : ''}">
      <div class="wday-h"><span class="big num">${date.getDate()}</span><span class="sub">周${zh[date.getDay()]}<br>${date.getMonth() + 1}月</span></div>
      ${tags ? `<div class="tags">${tags}</div>` : ''}
      ${d?.slots?.length ? slotsHtml(d.slots) : `<span class="none">${icon('moon')}休息</span>`}
    </article>`;
  }).join('');
}

const VIEWS = ['month', 'week', 'purchase'];
function tab(name) {
  const view = VIEWS.includes(name) ? name : 'month';
  document.querySelectorAll('[data-tab]').forEach(b => {
    const on = b.dataset.tab === view;
    b.classList.toggle('active', on);
    b.setAttribute('aria-current', on ? 'page' : 'false');
  });
  for (const v of VIEWS) $(`${v}View`).classList.toggle('hide', v !== view);
  if (view === 'week') renderWeek();
  window.scrollTo({ top: 0 });
  window.dispatchEvent(new CustomEvent('zhiborl:tab', { detail: view }));
}
const tabFromHash = () => (location.hash.slice(1).split('/')[0] || 'month');

document.querySelectorAll('[data-tab]').forEach(b => b.addEventListener('click', () => {
  const hash = `#${b.dataset.tab}`;
  if (location.hash !== hash) location.hash = hash;
  else tab(b.dataset.tab);
}));
window.addEventListener('hashchange', () => tab(tabFromHash()));
$('prev').onclick = () => { month.setMonth(month.getMonth() - 1); renderMonth(); };
$('next').onclick = () => { month.setMonth(month.getMonth() + 1); renderMonth(); };
$('today').onclick = () => { month = firstOfMonth(today()); selectedDate = todayText(); renderMonth(); };
$('weekPrev').onclick = () => { week.setDate(week.getDate() - 7); renderWeek(); };
$('weekNext').onclick = () => { week.setDate(week.getDate() + 7); renderWeek(); };
$('weekToday').onclick = () => { week = today(); renderWeek(); };
document.querySelectorAll('[data-summary]').forEach(c => c.addEventListener('click', () => {
  summaryKind = summaryKind === c.dataset.summary ? null : c.dataset.summary;
  renderSummary();
}));

function syncInfo(sync) {
  if (!sync?.lastSuccessAt) return { text: '同步中', stale: true };
  const time = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(sync.lastSuccessAt));
  // 超过 1 小时没同步成功（授权失效、WPS 表改名等），提醒维护的同事。
  const stale = sync.status === 'auth_required' || Date.now() - new Date(sync.lastSuccessAt) > 60 * 60_000;
  return { text: stale ? `同步暂停 · ${time}` : `更新于 ${time}`, stale };
}

async function load() {
  $('calendar').innerHTML = `<div class="empty" style="grid-column:1/-1">${icon('refresh')}加载中</div>`;
  try {
    const response = await fetch('api/schedule', { cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    days = data.days ?? [];
    byDate = new Map(days.map(d => [d.date, d]));
    const info = syncInfo(data.sync);
    document.querySelectorAll('[data-sync-text]').forEach(el => { el.textContent = info.text; });
    document.querySelectorAll('[data-sync-dot]').forEach(el => el.classList.toggle('stale', info.stale));
    if (data.version) $('versionNote').textContent = `版本 ${data.version}`;
    renderMonth();
    if (!$('weekView').classList.contains('hide')) renderWeek();
  } catch (error) {
    console.error('排班读取失败', error);
    $('calendar').innerHTML = `<div class="empty" style="grid-column:1/-1">${icon('refresh')}暂时读取不到，请稍后刷新</div>`;
  }
}

tab(tabFromHash());
load();
