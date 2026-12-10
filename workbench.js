const byId = id => document.getElementById(id);
const form = byId('scenario');
const start = byId('start');
const browserMode = document.documentElement.dataset.runtime === 'browser';
const presetButtons = [...document.querySelectorAll('[data-preset]')];
const presets = [
  { n_aps: 16, n_ues: 8, serving_aps: 4, n_slots: 160, n_rbs: 6, pilot_count: 8, max_users_per_rb: 3 },
  { n_aps: 64, n_ues: 32, serving_aps: 6, n_slots: 160, n_rbs: 12, pilot_count: 16, max_users_per_rb: 4 },
  { n_aps: 256, n_ues: 128, serving_aps: 8, n_slots: 160, n_rbs: 24, pilot_count: 32, max_users_per_rb: 4 },
];
const themes = {
  grid: '#233247', tick: '#9db0c7', line: '#70e0cc', ap: '#8db9ff', ue: '#70e0cc', edge: '#405974', validation: '#f3b781',
};
const schedulerNames = { round_robin: '轮询', proportional_fair: '比例公平' };
const powerNames = { equal: '等功率', max_min: 'Max-min', max_min_fast: 'Max-min（加速）' };
const traceLabels = { arrival: '入队', attempt: '发送', delivered: '交付', retry: '待重传', drop_queue: '队列溢出', drop_attempts: '重传用尽' };

let currentResult;
let calibrationPoints = [];
let validationPoints = [];
let browserWorker;
let browserReady = false;

function format(value, decimals = 0) {
  return Number.isFinite(value) ? value.toLocaleString('zh-CN', { maximumFractionDigits: decimals }) : '—';
}

function withUnit(value, unit, decimals = 0) {
  return Number.isFinite(value) ? `${format(value, decimals)} ${unit}` : '—';
}

function metric(value) {
  if (value > 0 && value < 0.0005) return '<0.001';
  return format(value, 3);
}

function details(id, items) {
  const content = items.map(([label, value]) => {
    const row = document.createElement('div');
    const term = document.createElement('dt');
    const data = document.createElement('dd');
    term.textContent = label;
    data.textContent = value;
    row.append(term, data);
    return row;
  });
  byId(id).replaceChildren(...content);
}

function setPreset(selected) {
  for (const [field, value] of Object.entries(presets[selected])) form.elements[field].value = value;
  selectPreset();
}

function selectPreset() {
  form.elements.serving_aps.max = form.elements.n_aps.value || '256';
  for (const button of presetButtons) {
    const preset = presets[Number(button.dataset.preset)];
    const match = Object.entries(preset).every(([field, value]) => Number(form.elements[field].value) === value);
    button.setAttribute('aria-pressed', String(match));
  }
}

function optionsForTopology(topology) {
  const select = byId('topology-user');
  const all = new Option('全部终端', '');
  const users = topology.ue_xy.map((_, index) => new Option(`UE ${index + 1}`, String(index)));
  select.replaceChildren(all, ...users);
  if (users.length > 32) select.value = '0';
}

function canvasSurface(id) {
  const canvas = byId(id);
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return null;
  const density = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(width * density);
  canvas.height = Math.round(height * density);
  const context = canvas.getContext('2d');
  context.scale(density, density);
  context.font = '10px system-ui, sans-serif';
  return { context, width, height };
}

function drawTopology(topology) {
  const frame = canvasSurface('topology');
  if (!frame || !topology.ap_xy.length || !topology.ue_xy.length) return;
  const { context, width, height } = frame;
  const coordinates = topology.ap_xy.concat(topology.ue_xy);
  const xs = coordinates.map(point => point[0]);
  const ys = coordinates.map(point => point[1]);
  const side = topology.area_side_m;
  const minX = side ? 0 : Math.min(...xs), minY = side ? 0 : Math.min(...ys);
  const dx = side ?? Math.max(1, Math.max(...xs) - minX);
  const dy = side ?? Math.max(1, Math.max(...ys) - minY);
  const scale = Math.min((width - 34) / dx, (height - 37) / dy);
  const left = (width - dx * scale) / 2;
  const bottom = (height + dy * scale) / 2;
  const x = value => left + (value - minX) * scale;
  const y = value => bottom - (value - minY) * scale;

  context.strokeStyle = themes.grid;
  context.lineWidth = 1;
  for (let column = 1; column < 5; column++) {
    context.beginPath();
    context.moveTo(width * column / 5, 0);
    context.lineTo(width * column / 5, height);
    context.stroke();
  }
  for (let row = 1; row < 5; row++) {
    context.beginPath();
    context.moveTo(0, height * row / 5);
    context.lineTo(width, height * row / 5);
    context.stroke();
  }

  const selected = byId('topology-user').value;
  const selectedUser = selected ? Number(selected) : null;
  const showAll = topology.ue_xy.length <= 32;
  const showEdges = selectedUser !== null || showAll;
  byId('association-legend').hidden = !showEdges;
  if (showEdges) {
    context.strokeStyle = themes.edge;
    context.lineWidth = selectedUser === null ? 1 : 2;
    context.beginPath();
    topology.association.forEach((row, ap) => {
      row.forEach((link, ue) => {
        if (!link || (selectedUser !== null && selectedUser !== ue)) return;
        const [apX, apY] = topology.ap_xy[ap];
        const [ueX, ueY] = topology.ue_xy[ue];
        context.moveTo(x(apX), y(apY));
        context.lineTo(x(ueX), y(ueY));
      });
    });
    context.stroke();
  }

  context.fillStyle = themes.ap;
  const apSize = topology.ap_xy.length > 64 ? 3 : 5;
  for (const [pointX, pointY] of topology.ap_xy) {
    context.fillRect(x(pointX) - apSize / 2, y(pointY) - apSize / 2, apSize, apSize);
  }
  context.fillStyle = themes.ue;
  topology.ue_xy.forEach(([pointX, pointY], index) => {
    context.beginPath();
    context.arc(x(pointX), y(pointY), index === selectedUser ? 6 : topology.ue_xy.length > 32 ? 2.5 : 4, 0, 2 * Math.PI);
    context.fill();
  });
  context.fillStyle = themes.tick;
  context.textAlign = 'right';
  const scaleLabel = side ? `区域边长 ${format(side)} m` : `图宽 ${format(width / scale)} m`;
  context.fillText(scaleLabel, width - 8, height - 8);
}

function drawLine(id, points, { xTitle, yTitle, top, markers = [], xDecimals = 0 }) {
  const frame = canvasSurface(id);
  if (!frame || !points.length) return;
  const { context, width, height } = frame;
  const plot = { left: 43, right: width - 20, top: 25, bottom: height - 39 };
  const xs = points.concat(markers).map(point => point[0]);
  const xmin = Math.min(...xs), xmax = Math.max(...xs);
  const span = xmax - xmin;
  const x = value => span ? plot.left + (value - xmin) / span * (plot.right - plot.left) : (plot.left + plot.right) / 2;
  const y = value => plot.bottom - value / top * (plot.bottom - plot.top);

  context.fillStyle = themes.tick;
  context.strokeStyle = themes.grid;
  context.textAlign = 'right';
  context.textBaseline = 'middle';
  for (let tick = 0; tick <= 4; tick++) {
    const value = top * tick / 4;
    const plotted = y(value);
    context.beginPath();
    context.moveTo(plot.left, plotted);
    context.lineTo(plot.right, plotted);
    context.stroke();
    context.fillText(format(value, 2), plot.left - 6, plotted);
  }
  context.textAlign = 'center';
  const divisions = span ? Math.min(4, Math.max(1, Math.round(span))) : 0;
  for (let tick = 0; tick <= divisions; tick++) {
    const value = divisions ? xmin + span * tick / divisions : xmin;
    context.fillText(format(value, xDecimals), x(value), plot.bottom + 11);
  }
  context.textAlign = 'left';
  context.fillText(yTitle, 9, 12);
  context.textAlign = 'right';
  context.fillText(xTitle, plot.right, height - 8);

  context.strokeStyle = themes.line;
  context.fillStyle = themes.line;
  context.lineWidth = 1.75;
  context.beginPath();
  for (const [index, [xValue, yValue]] of points.entries()) {
    if (index === 0) context.moveTo(x(xValue), y(yValue));
    else context.lineTo(x(xValue), y(yValue));
  }
  context.stroke();
  if (points.length <= 24) {
    for (const [xValue, yValue] of points) {
      context.beginPath();
      context.arc(x(xValue), y(yValue), 2.5, 0, 2 * Math.PI);
      context.fill();
    }
  }
  context.fillStyle = themes.validation;
  for (const [xValue, yValue] of markers) {
    context.beginPath();
    context.arc(x(xValue), y(yValue), 3, 0, 2 * Math.PI);
    context.fill();
  }
}

function drawResult() {
  if (!currentResult) return;
  const { slots, topology } = currentResult;
  drawTopology(topology);
  const points = slots.map(slot => [slot.slot, slot.queued]);
  const max = Math.max(4, ...points.map(point => point[1]));
  const step = 10 ** Math.floor(Math.log10(max / 4));
  const top = 4 * step * Math.ceil(max / (4 * step));
  drawLine('traffic', points, { xTitle: '时隙', yTitle: '分组数', top });
  if (calibrationPoints.length) {
    drawLine('calibration', calibrationPoints, {
      xTitle: 'SINR（dB）', yTitle: '分组错误率', top: 1, markers: validationPoints, xDecimals: 1,
    });
  }
}

function renderCalibration(calibration) {
  const mapPoints = points => points
    .filter(point => Number.isFinite(point.sinr_db) && Number.isFinite(point.observed_bler))
    .map(point => [point.sinr_db, point.observed_bler]);
  calibrationPoints = mapPoints(calibration?.calibration ?? []);
  validationPoints = mapPoints(calibration?.validation ?? []);
  byId('calibration-section').hidden = !calibrationPoints.length;
  byId('validation-legend').hidden = !validationPoints.length;
  if (calibrationPoints.length) {
    const payload = calibration.waveform?.payload_bits;
    byId('calibration-caption').textContent = Number.isFinite(payload) ? `AWGN 波形 · 每块 ${payload} bit 有效载荷` : 'AWGN 波形';
  }
}

function packetKey(event) { return `${event.ue}:${event.packet}`; }

function renderTrace(events) {
  const packet = byId('replay-packet').value;
  const filtered = packet ? events.filter(event => packetKey(event) === packet) : events;
  const preview = filtered.slice(0, 18);
  byId('replay-note').textContent = `显示 ${preview.length} / ${filtered.length} 条事件，导出结果包含 ${events.length} 条记录。`;
  const rows = preview.map(event => {
    const row = document.createElement('tr');
    const values = [event.slot, `UE ${event.ue + 1}`, event.packet, traceLabels[event.event] ?? event.event,
      event.rb ?? '—', event.attempt ?? '—'];
    for (const value of values) row.insertCell().textContent = value;
    return row;
  });
  byId('replay-rows').replaceChildren(...rows);
}

function optionsForTrace(events) {
  byId('replay-section').hidden = !events.length;
  const packets = new Map(events.map(event => [packetKey(event), `UE ${event.ue + 1} / 包 ${event.packet}`]));
  const choices = [...packets].map(([key, label]) => new Option(label, key));
  byId('replay-packet').replaceChildren(new Option('全部记录', ''), ...choices);
  renderTrace(events);
}

function renderResult(result) {
  currentResult = result;
  const { config, summary, topology } = result;
  const strategy = [schedulerNames[config.scheduler], powerNames[config.power_policy]].filter(Boolean).join(' / ');
  byId('scenario-summary').textContent = `${config.n_aps} AP / ${config.n_ues} UE · ${config.n_slots} 时隙 · 种子 ${config.seed} · ${strategy}`;
  byId('goodput').textContent = metric(summary.throughput_mbps);
  byId('p5').textContent = metric(summary.p5_user_mbps);
  byId('delay').textContent = metric(summary.p95_delay_ms);
  byId('drops').textContent = Number.isFinite(summary.drop_rate) ? metric(100 * summary.drop_rate) : '—';
  details('delivery-details', [
    ['成功交付', format(summary.delivered_packets)], ['待处理分组', format(summary.pending_packets)],
    ['发送尝试', format(summary.attempts)], ['重传次数', format(summary.retransmissions)],
    ['每终端平均队列', withUnit(summary.mean_queue_packets, '包', 2)], ['平均 SINR', withUnit(summary.mean_sinr_db, 'dB', 2)],
    ['信道估计 NMSE', metric(summary.csi_nmse)],
  ]);
  const runtime = [
    ['仿真耗时', withUnit(summary.runtime_seconds, 's', 3)], ['时隙决策 P95', withUnit(summary.decision_p95_ms, 'ms', 3)],
    ['仿真时隙 / 秒', summary.runtime_seconds > 0 ? format(config.n_slots / summary.runtime_seconds, 0) : '—'],
    ['复现指纹', typeof result.fingerprint === 'string' ? result.fingerprint.slice(0, 12) : '—'],
  ];
  if (Number.isFinite(summary.peak_rss_mb)) runtime.push(['进程峰值内存', withUnit(summary.peak_rss_mb, 'MiB', 1)]);
  details('runtime-details', runtime);
  optionsForTopology(topology);
  renderCalibration(result.calibration);
  optionsForTrace(result.trace ?? []);
  byId('placeholder').hidden = true;
  byId('results').hidden = false;
  byId('download').disabled = false;
  drawResult();
}

function readConfig() {
  const data = {};
  for (const control of form.elements) {
    if (!control.name || control.value === '') continue;
    data[control.name] = control.type === 'number' ? control.valueAsNumber : control.value;
  }
  return data;
}

function runInBrowser(payload) {
  const worker = browserWorker ??= new Worker('./runtime/browser-worker.js');
  return new Promise((resolve, reject) => {
    const failWorker = message => {
      clearTimeout(timeout);
      worker.terminate();
      browserWorker = undefined;
      browserReady = false;
      reject(new Error(message));
    };
    const timeout = setTimeout(() => failWorker('仿真等待超时。请检查网络，或减少场景规模后重试。'), 120_000);
    worker.onerror = () => failWorker('浏览器未能启动仿真线程，请刷新后重试。');
    worker.onmessage = ({ data }) => {
      clearTimeout(timeout);
      if (data.error) {
        reject(new Error(data.error));
      } else {
        browserReady = true;
        resolve(data.result);
      }
    };
    worker.postMessage(payload);
  });
}

async function runOnServer(payload) {
  const response = await fetch('/api/run', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? '仿真请求失败。');
  return result;
}

async function run() {
  if (start.disabled || !form.reportValidity()) return;
  start.disabled = true;
  start.textContent = '正在运行';
  byId('workspace').setAttribute('aria-busy', 'true');
  const state = byId('run-state');
  state.dataset.error = 'false';
  state.textContent = browserMode && !browserReady ? '首次运行正在加载浏览器计算环境…' : '计算接收信号并推进业务队列…';
  try {
    const payload = JSON.stringify(readConfig());
    const result = await (browserMode ? runInBrowser(payload) : runOnServer(payload));
    renderResult(result);
    state.textContent = '运行完成，结果可导出。';
  } catch (error) {
    state.dataset.error = 'true';
    state.textContent = !browserMode && error instanceof TypeError ? '连接失败，请确认本地仿真服务已启动。' : error.message;
  } finally {
    byId('workspace').setAttribute('aria-busy', 'false');
    start.disabled = false;
    start.textContent = '运行仿真';
  }
}

function exportResult() {
  if (!currentResult) return;
  const report = new Blob([JSON.stringify(currentResult, null, 2)], { type: 'application/json' });
  const name = currentResult.fingerprint?.slice(0, 12) ?? currentResult.config.seed;
  const url = URL.createObjectURL(report);
  const link = document.createElement('a');
  link.href = url;
  link.download = `cellfree-ofdm-${name}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function initialize() {
  const indicator = byId('service-state');
  const dot = indicator.firstElementChild;
  if (browserMode) {
    byId('portfolio-link').hidden = false;
    indicator.dataset.state = 'ready';
    indicator.replaceChildren(dot, '浏览器计算');
    try {
      const response = await fetch('./runtime/example.json');
      if (!response.ok) throw new Error();
      const example = await response.json();
      if (!currentResult && !start.disabled) {
        renderResult(example);
        byId('run-state').textContent = '已载入预计算示例。点击运行可按当前参数重新仿真。';
      }
    } catch {
      if (!currentResult && !start.disabled) byId('run-state').textContent = '点击运行开始仿真。';
    }
    return;
  }
  try {
    const response = await fetch('/api/health');
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error('offline');
    indicator.dataset.state = 'ready';
    indicator.replaceChildren(dot, '仿真服务已连接');
    if (!currentResult && !start.disabled) await run();
  } catch {
    indicator.dataset.state = 'offline';
    indicator.replaceChildren(dot, '仿真服务未连接');
  }
}

for (const button of presetButtons) button.addEventListener('click', () => setPreset(Number(button.dataset.preset)));
form.addEventListener('input', selectPreset);
form.addEventListener('invalid', event => {
  const folded = event.target.closest('details');
  if (folded) folded.open = true;
}, true);
form.addEventListener('submit', event => {
  event.preventDefault();
  void run();
});
byId('download').addEventListener('click', exportResult);
byId('topology-user').addEventListener('change', () => drawTopology(currentResult.topology));
byId('replay-packet').addEventListener('change', () => renderTrace(currentResult.trace ?? []));
const chartObserver = new ResizeObserver(drawResult);
for (const id of ['topology', 'traffic', 'calibration']) chartObserver.observe(byId(id));
selectPreset();
void initialize();
