const $ = (id) => document.getElementById(id);
const dash = '—';
const interval = 30_000;
const stats = ['total', 'normal', 'abnormal', 'avgMs', 'certMinDays'];
const histories = new Map(stats.map((key) => [key, []]));
const CERT_ALERT = 14;
const CERT_NORMAL = 30;
const certLabels = { alert: '警報', notice: '注意', normal: '正常' };
const dateTime = new Intl.DateTimeFormat('zh-TW', {
  timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const axisTime = new Intl.DateTimeFormat('zh-TW', {
  timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
let snapshot;
let chartSeries = [];
let certificateSeries = [];

const formatTime = (time) => dateTime.format(new Date(time));
const percent = (value) => value == null ? dash : `${value.toFixed(1)}%`;
const reaction = (result) => result?.ms == null ? dash : `${result.ms} ms`;
const statusText = (up) => up ? '正常' : '異常';
const certState = (days) => days < CERT_ALERT ? 'alert' : days < CERT_NORMAL ? 'notice' : 'normal';
const certReading = (days, state) => `${days} 天 · ${certLabels[state]}`;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function svg(tag, attributes = {}, text) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (text != null) node.textContent = text;
  return node;
}

function updateClock() {
  const now = new Date();
  $('clock').dateTime = now.toISOString();
  $('clock').textContent = formatTime(now);
}

function drawTrace(parent, points, pathClass, dotClass) {
  for (const segment of points) {
    if (segment.length === 1) {
      const [[cx, cy]] = segment;
      parent.append(svg('circle', { cx, cy, r: 2.5, class: dotClass }));
    } else {
      const d = segment.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(2)},${y.toFixed(2)}`).join(' ');
      parent.append(svg('path', { d, class: pathClass }));
    }
  }
}

function traces(values, project) {
  const segments = [];
  let segment = [];
  for (const [index, value] of values.entries()) {
    const point = project(value, index);
    if (point === null) {
      if (segment.length) segments.push(segment);
      segment = [];
    } else {
      segment.push(point);
    }
  }
  if (segment.length) segments.push(segment);
  return segments;
}

function renderStats(summary) {
  for (const key of stats) {
    const metric = $(key);
    metric.textContent = summary[key] ?? dash;
    metric.closest('.stat').toggleAttribute('data-active', summary[key] > 0);

    const history = histories.get(key);
    history.push(summary[key] ?? null);
    if (history.length > 60) history.shift();
    const plot = $(`spark-${key}`);
    plot.replaceChildren();
    const max = Math.max(1, ...history);
    const min = key === 'certMinDays' ? Math.min(0, ...history) : 0;
    const segments = traces(history, (value, i) => value === null ? null : [
      117 - (history.length - 1 - i) * 114 / 59, 29 - (value - min) / (max - min) * 25,
    ]);
    drawTrace(plot, segments, 'spark', 'spark-dot');
  }
  const certTile = $('certMinDays').closest('.stat');
  const certNote = $('cert-state');
  const hasCertificate = Number.isFinite(summary.certMinDays);
  const state = hasCertificate ? certState(summary.certMinDays) : '';
  certTile.dataset.certState = state;
  certNote.textContent = certLabels[state] ?? '';
  certNote.hidden = $('cert-unit').hidden = !hasCertificate;
  $('availability').textContent = percent(summary.avail24h);
  $('updated').dateTime = summary.lastUpdated;
  $('updated').textContent = formatTime(summary.lastUpdated);
}

function renderLane(station, previousFocus, tracksToEnd) {
  const { group, groupName, id, label, avail24h, results } = station;
  const key = `${group}/${id}`;
  const row = element('div', null, 'lane');
  const name = element('div', null, 'lane-name');
  name.append(element('span', group, 'station-code'), element('span', groupName ?? '未命名群組'),
    element('span', label, 'station-code'));
  const availability = element('span', null, 'numeric');
  availability.append(element('small', '24 小時'), document.createTextNode(percent(avail24h)));
  const track = element('div', null, 'lane-track');
  row.append(name, track, availability);

  if (!results.length) {
    track.append(element('span', '異常，沒有檢查紀錄', 'inspection'));
    return row;
  }

  const strip = element('div', null, 'checks');
  strip.dataset.station = key;
  strip.setAttribute('role', 'group');
  strip.setAttribute('aria-label', `${group} ${label} 檢查紀錄`);
  const inspection = element('span', null, 'inspection');
  track.append(strip, inspection);
  const buttons = results.map((result) => {
    const button = element('button', null, 'check');
    button.type = 'button';
    button.dataset.time = result.t;
    button.dataset.state = result.ok ? 'up' : 'down';
    button.tabIndex = -1;
    button.setAttribute('aria-label', `${statusText(result.ok)}，${formatTime(result.t)}，${reaction(result)}`);
    return button;
  });
  strip.append(...buttons);

  function inspect(index) {
    const result = results[index];
    inspection.replaceChildren(
      element('b', statusText(result.ok)),
      document.createTextNode(`　${formatTime(result.t)} UTC+8　${reaction(result)}`),
    );
  }

  const keepingFocus = previousFocus?.station === key;
  const previous = keepingFocus ? buttons.findLastIndex((button) => button.dataset.time === previousFocus.time) : -1;
  let active = previous < 0 ? buttons.length - 1 : previous;
  buttons[active].tabIndex = 0;
  inspect(active);
  tracksToEnd.push({ strip, button: keepingFocus ? buttons[active] : null });

  function select(index) {
    buttons[active].tabIndex = -1;
    active = index;
    buttons[active].tabIndex = 0;
    inspect(active);
  }
  buttons.forEach((button, index) => {
    button.addEventListener('focus', () => select(index));
    button.addEventListener('click', () => select(index));
    button.addEventListener('mouseenter', () => inspect(index));
  });
  strip.addEventListener('mouseleave', () => inspect(active));
  strip.addEventListener('keydown', (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    let next;
    switch (event.key) {
      case 'ArrowLeft': next = Math.max(0, active - 1); break;
      case 'ArrowRight': next = Math.min(buttons.length - 1, active + 1); break;
      case 'Home': next = 0; break;
      case 'End': next = buttons.length - 1; break;
      default: return;
    }
    event.preventDefault();
    buttons[next].focus();
  });
  return row;
}

function renderTimelines(stations) {
  const container = $('timelines');
  const focused = document.activeElement;
  const previousFocus = focused.matches('.check')
    ? { station: focused.parentElement.dataset.station, time: focused.dataset.time } : null;
  const tracksToEnd = [];
  container.replaceChildren(...(stations.length
    ? stations.map((station) => renderLane(station, previousFocus, tracksToEnd))
    : [element('p', '目前沒有站點資料', 'empty')]));
  for (const { strip, button } of tracksToEnd) {
    if (button) {
      button.focus({ preventScroll: true });
      strip.scrollLeft = button.getBoundingClientRect().left - strip.getBoundingClientRect().left -
        (strip.clientWidth - button.clientWidth) / 2;
    } else {
      strip.scrollLeft = strip.scrollWidth;
    }
  }
  if (previousFocus && !tracksToEnd.some(({ button }) => button)) $('monitor').focus({ preventScroll: true });
}

function prepareTrend(stations) {
  chartSeries = stations.map(({ id, results }, index) => ({
    id, index,
    points: results.map(({ t, ms }) => ({ time: Date.parse(t), ms })),
  })).filter(({ points }) => points.some(({ ms }) => ms !== null));
  const hasData = chartSeries.length > 0;
  $('trend-empty').hidden = hasData;
  $('trend-empty').textContent = '目前沒有回應時間資料';
  $('trend-chart').toggleAttribute('hidden', !hasData);
  $('trend-legend').hidden = !hasData;
  $('trend-legend').replaceChildren(...chartSeries.map(({ id, index }) => {
    const item = element('li');
    const mark = svg('svg', { viewBox: '0 0 28 14', 'aria-hidden': 'true', class: `series series-${index % 8}` });
    mark.append(svg('line', { x1: 0, x2: 28, y1: 7, y2: 7 }));
    item.append(mark, document.createTextNode(id));
    return item;
  }));
  drawTrend();
}

function drawTrend() {
  if (!chartSeries.length) return;
  const chart = $('trend-chart');
  const { width, height } = chart.getBoundingClientRect();
  if (width < 140 || height < 80) return;
  const samples = chartSeries.flatMap(({ points }) => points);
  const first = Math.min(...samples.map(({ time }) => time));
  const last = Math.max(...samples.map(({ time }) => time));
  const maxMs = Math.max(1, ...samples.map(({ ms }) => ms ?? 0));
  const magnitude = 10 ** Math.floor(Math.log10(maxMs / 4));
  const step = ([1, 2, 5, 10].find((scale) => scale * magnitude >= maxMs / 4) ?? 10) * magnitude;
  const upper = Math.ceil(maxMs / step) * step;
  const left = Math.max(40, `${upper}`.length * 8 + 12);
  const right = width - 12;
  const top = 12;
  const bottom = height - 27;
  const x = (time) => first === last ? (left + right) / 2 : left + (time - first) / (last - first) * (right - left);
  const y = (ms) => bottom - ms / upper * (bottom - top);

  chart.setAttribute('viewBox', `0 0 ${width} ${height}`);
  chart.replaceChildren();
  for (let i = 0; i <= 4 && i * step <= upper; i++) {
    const ms = i * step;
    chart.append(
      svg('line', { x1: left, x2: right, y1: y(ms), y2: y(ms), class: 'trend-grid' }),
      svg('text', { x: left - 7, y: y(ms) + 4, 'text-anchor': 'end', class: 'trend-tick' },
        Number(ms.toPrecision(3)).toString()),
    );
  }
  const ticks = first === last ? 1 : Math.max(2, Math.min(7, Math.floor((right - left) / 105) + 1));
  for (let i = 0; i < ticks; i++) {
    const time = ticks === 1 ? first : first + i * (last - first) / (ticks - 1);
    chart.append(svg('text', {
      x: x(time), y: height - 6, class: 'trend-tick',
      'text-anchor': ticks === 1 ? 'middle' : i === 0 ? 'start' : i === ticks - 1 ? 'end' : 'middle',
    }, axisTime.format(time)));
  }
  for (const { index, points } of chartSeries) {
    const series = svg('g', { class: `series series-${index % 8}` });
    drawTrace(series, traces(points, ({ time, ms }) => ms === null ? null : [x(time), y(ms)]), '', '');
    chart.append(series);
  }
}

function prepareCertificates(stations) {
  certificateSeries = stations.filter(({ certDays }) => Number.isFinite(certDays))
    .sort((a, b) => a.certDays - b.certDays || a.id.localeCompare(b.id));
  const hasData = certificateSeries.length > 0;
  $('cert-chart').toggleAttribute('hidden', !hasData);
  $('cert-empty').hidden = hasData;
  $('cert-empty').textContent = '目前沒有可繪製的憑證資料';
  const caption = $('cert-caption');
  caption.textContent = `無憑證資料：${stations.length - certificateSeries.length} 站`;
  caption.hidden = false;
  drawCertificates();
}

function drawCertificates() {
  if (!certificateSeries.length) return;
  const chart = $('cert-chart');
  const { width } = chart.getBoundingClientRect();
  const em = Number.parseFloat(getComputedStyle(chart).fontSize);
  const left = 4.5 * em;
  const right = width - 8 * em;
  if (right <= left) return;

  const min = Math.min(0, certificateSeries[0].certDays);
  const max = Math.max(CERT_NORMAL, certificateSeries.at(-1).certDays);
  const x = (days) => left + (days - min) / (max - min) * (right - left);
  const stagger = x(CERT_NORMAL) - x(CERT_ALERT) < 3.25 * em;
  const top = (stagger ? 3.25 : 2) * em;
  const rowHeight = 2.25 * em;
  const height = top + rowHeight * certificateSeries.length;
  const zero = x(0);
  chart.setAttribute('viewBox', `0 0 ${width} ${height}`);
  chart.setAttribute('height', height);
  chart.replaceChildren(svg('line', { x1: zero, x2: zero, y1: top, y2: height, class: 'cert-zero' }));

  for (const [index, { id, certDays }] of certificateSeries.entries()) {
    const y = top + (index + .5) * rowHeight;
    const end = x(certDays);
    const state = certState(certDays);
    const row = svg('g', { 'data-cert-state': state });
    row.append(
      svg('text', { x: 0, y, class: 'cert-station' }, id),
      certDays === 0
        ? svg('circle', { cx: zero, cy: y, r: 2, class: 'cert-bar' })
        : svg('rect', { x: Math.min(zero, end), y: y - 5, width: Math.abs(end - zero), height: 10, class: 'cert-bar' }),
      svg('text', { x: width, y, 'text-anchor': 'end', class: 'cert-reading' }, certReading(certDays, state)),
    );
    chart.append(row);
  }

  for (const [index, days] of [CERT_ALERT, CERT_NORMAL].entries()) {
    const mark = x(days);
    const y = (.75 + (stagger ? index * 1.25 : 0)) * em;
    chart.append(
      svg('line', { x1: mark, x2: mark, y1: top - 5, y2: height, class: 'cert-threshold' }),
      svg('text', { x: mark, y, 'text-anchor': 'middle', class: 'cert-tick' }, `${days} 天`),
    );
  }
}

function renderDetails(stations) {
  const table = $('details');
  if (!stations.length) {
    const cell = element('td', '目前沒有站點資料');
    cell.colSpan = 7;
    const row = element('tr');
    row.append(cell);
    table.replaceChildren(row);
    return;
  }
  table.replaceChildren(...stations.map((station) => {
    const latest = station.results.at(-1);
    const row = element('tr');
    const name = element('th', station.id, 'station-code');
    name.scope = 'row';
    const stateCell = element('td');
    const state = element('span', statusText(station.up), 'state');
    state.dataset.state = station.up ? 'up' : 'down';
    stateCell.append(state);
    const certCell = element('td', null, 'numeric');
    if (Number.isFinite(station.certDays)) {
      certCell.dataset.certState = certState(station.certDays);
      certCell.textContent = certReading(station.certDays, certCell.dataset.certState);
    } else {
      const missing = element('span', dash);
      missing.setAttribute('aria-hidden', 'true');
      certCell.append(missing, element('span', '無資料', 'visually-hidden'));
    }
    const timeCell = element('td', latest ? null : dash);
    if (latest) {
      const time = element('time', formatTime(latest.t));
      time.dateTime = latest.t;
      timeCell.append(time);
    }
    row.append(name, element('td', [station.group, station.groupName].filter(Boolean).join(' ')),
      stateCell, element('td', latest?.ms ?? dash, 'numeric'),
      element('td', percent(station.avail24h), 'numeric'), certCell, timeCell);
    return row;
  }));
}

function overallState({ total, abnormal }) {
  return total === 0 ? 'waiting' : abnormal > 0 ? 'down' : 'up';
}

function render(data) {
  const state = overallState(data.summary);
  const text = state === 'waiting' ? '尚無站點' : statusText(state === 'up');
  $('overall').dataset.state = state;
  $('overall').textContent = text;
  if (snapshot && state !== overallState(snapshot.summary)) {
    $('announcement').textContent = `整體狀態：${text}`;
  }
  renderStats(data.summary);
  renderTimelines(data.stations);
  prepareTrend(data.stations);
  prepareCertificates(data.stations);
  renderDetails(data.stations);
}

async function poll() {
  const notice = $('notice');
  let data;
  try {
    const response = await fetch('/api/status.json', { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error('Status API unavailable');
    data = await response.json();
  } catch {
    notice.textContent = '資料暫時無法取得';
    notice.hidden = false;
    return;
  }
  if (Date.now() - Date.parse(data.summary.lastUpdated) >= interval * 2.5) {
    notice.textContent = '上游尚未更新，顯示最後一份快照';
    notice.hidden = false;
  } else {
    notice.hidden = true;
  }
  if (snapshot?.generatedAt === data.generatedAt) return;
  render(data);
  snapshot = data;
}

new ResizeObserver(drawTrend).observe($('trend-chart'));
new ResizeObserver(drawCertificates).observe($('cert-chart'));
updateClock();
setInterval(updateClock, 1000);
void poll();
setInterval(poll, interval);
