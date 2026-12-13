(() => {
  'use strict';
  const teal = '#008578', blue = '#3563db', orange = '#e36a1b';
  const tick = '#536a7a', grid = '#dce6ea';
  const clamp = (v, min, max) => Math.max(min, Math.min(v, max));
  const number = (value, digits = 0) => value.toLocaleString('zh-CN', { maximumFractionDigits: digits });
  const tip = document.createElement('div');
  tip.className = 'chart-tooltip';
  tip.hidden = true;
  tip.setAttribute('role', 'tooltip');
  document.body.append(tip);
  let result, selected, mode, onPick;

  function hideTip() {
    tip.hidden = true;
  }

  function showTip(x, y, text) {
    tip.textContent = text;
    tip.hidden = false;
    const right = window.innerWidth - tip.offsetWidth - 8;
    const bottom = window.innerHeight - tip.offsetHeight - 8;
    tip.style.left = clamp(x + 14 > right ? x - tip.offsetWidth - 14 : x + 14, 8, right) + 'px';
    tip.style.top = clamp(y + 14 > bottom ? y - tip.offsetHeight - 14 : y + 14, 8, bottom) + 'px';
  }

  function line(ctx, color, x, y, x2, y2, width = 1) {
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x2, y2);
    ctx.lineWidth = width;
    ctx.strokeStyle = color;
    ctx.stroke();
  }

  function dot(ctx, color, x, y, r) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 1.2;
    ctx.strokeStyle = '#fff';
    ctx.stroke();
  }

  function topology(ctx, w, h) {
    const { ap_xy, ue_xy, area_side_m: side, association } = result.topology;
    // The two map axes must use the same metres-per-pixel scale.
    const span = Math.min(w - 36, h - 40);
    const left = (w - span) / 2, top = (h - span) / 2 - 4, bottom = top + span;
    const project = ([x, y], id) => ({ id, x: left + x * span / side, y: bottom - y * span / side });
    const aps = ap_xy.map(project), users = ue_xy.map(project);
    const active = users[selected];
    const serving = aps.filter(ap => association[ap.id][selected]);
    ctx.fillStyle = '#f7fafb';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#edf7f6';
    ctx.fillRect(left, top, span, span);
    const step = span / 10;
    for (let i = -Math.ceil(left / step); i <= 10 + left / step; i++) {
      const x = Math.round(left + i * step) + 0.5;
      line(ctx, i % 5 ? '#e5eeef' : grid, x, 0, x, bottom);
    }
    for (let i = 0; i <= 10; i++) {
      const y = Math.round(top + i * step) + 0.5;
      line(ctx, i % 5 ? '#e5eeef' : grid, 0, y, w, y);
    }
    ctx.strokeStyle = '#b8d2d3';
    ctx.strokeRect(left, top, span, span);
    ctx.fillStyle = tick;
    ctx.textAlign = 'left';
    ctx.fillText('0 m', left, bottom + 16);
    ctx.textAlign = 'center';
    ctx.fillText(number(side / 2, 1), w / 2, bottom + 16);
    ctx.textAlign = 'right';
    ctx.fillText(number(side, 1) + ' m', left + span, bottom + 16);
    for (const ap of serving) {
      line(ctx, '#ffffffc9', active.x, active.y, ap.x, ap.y, 3.4);
      line(ctx, orange, active.x, active.y, ap.x, ap.y, 1.55);
    }
    const dense = aps.length > 100;
    const size = dense ? 4.5 : 6.5;
    for (const { x, y, id } of aps) {
      ctx.fillStyle = teal;
      ctx.fillRect(x - size / 2, y - size / 2, size, size);
      ctx.strokeStyle = association[id][selected] ? orange : '#fff';
      ctx.lineWidth = association[id][selected] ? 1.6 : 0.9;
      ctx.strokeRect(x - size / 2, y - size / 2, size, size);
    }
    for (const u of users) {
      if (u !== active) dot(ctx, blue, u.x, u.y, dense ? 3.4 : 4.4);
    }
    for (const s of [-1, 1]) {
      line(ctx, orange, active.x + s * 7, active.y, active.x + s * 12, active.y, 1.5);
      line(ctx, orange, active.x, active.y + s * 7, active.x, active.y + s * 12, 1.5);
    }
    dot(ctx, orange, active.x, active.y, 6);
    ctx.canvas.setAttribute('aria-label', `边长 ${number(side, 1)} 米，终端 ${selected + 1} 关联接入点 ${serving.map(p => p.id + 1).join('、')}`);

    const points = users.concat(aps);
    function nearest(list, x, y, radius) {
      let found;
      for (const point of list) {
        const d = Math.hypot(point.x - x, point.y - y);
        if (d < radius) {
          found = point;
          radius = d;
        }
      }
      return found;
    }
    return {
      inspect(x, y) {
        const point = nearest(points, x, y, 12);
        if (!point) return;
        const index = users.indexOf(point);
        if (index < 0) {
          const coords = ap_xy[point.id].map(v => number(v, 1)).join(', ');
          return `AP ${point.id + 1} · (${coords}) m\n关联 ${association[point.id].filter(Boolean).length} 个终端`;
        }
        const user = result.users[index];
        return `UE ${index + 1} · ${number(user.throughput_mbps * 1000, 2)} kbit/s\n交付 ${user.delivered} 包 · 丢弃 ${user.dropped} 包`;
      },
      pick(x, y, touch) {
        const user = nearest(users, x, y, touch ? 18 : 9);
        if (user) onPick?.(user.id);
      },
    };
  }

  function plot(ctx, w, h, calibration) {
    const flow = mode === 'flow';
    const rows = calibration ? result.calibration?.calibration : result.slots;
    if (!rows?.length) return;
    const series = calibration ? [['observed_bler', teal]] :
      flow ? [['arrivals', blue], ['delivered', teal]] : [['queued', teal]];
    const key = calibration ? 'sinr_db' : 'slot';
    const start = rows[0][key], end = rows[rows.length - 1][key];
    let maximum = 4;
    for (const [field] of series) {
      for (const row of rows) maximum = Math.max(maximum, row[field]);
    }
    const scale = 10 ** Math.floor(Math.log10(maximum / 4));
    const cap = calibration ? 1 : 4 * scale * Math.ceil(maximum / (4 * scale));
    const left = Math.max(38, Math.ceil(ctx.measureText(number(cap)).width) + 9);
    const right = w - 19, top = 27, bottom = h - 33;
    const x = v => end === start ? (left + right) / 2 : left + (v - start) / (end - start) * (right - left);
    const y = v => bottom - v / cap * (bottom - top);
    ctx.fillStyle = tick;
    ctx.textAlign = 'left';
    ctx.fillText(calibration ? '误块率 BLER' : '分组数（包）', 0, 10);
    ctx.textAlign = 'right';
    ctx.fillText(calibration ? 'SINR（dB）' : '时隙编号', w - 1, 10);
    for (let i = 0; i <= 4; i++) {
      const value = cap * i / 4;
      ctx.setLineDash(i ? [3, 4] : []);
      line(ctx, grid, left, y(value), right, y(value));
      ctx.fillText(calibration ? value * 100 + '%' : number(value), left - 7, y(value));
    }
    ctx.setLineDash([]);
    ctx.textAlign = 'center';
    const steps = Math.min(w < 330 ? 3 : 5, end - start);
    for (let i = 0; i <= steps; i++) {
      const v = steps ? Math.round(start + i / steps * (end - start)) : start;
      ctx.fillText(String(v), x(v), bottom + 18);
    }
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    for (const [field, color] of series) {
      ctx.beginPath();
      for (const row of rows) ctx.lineTo(x(row[key]), y(row[field]));
      ctx.strokeStyle = color;
      ctx.lineWidth = flow ? 1.4 : 2;
      ctx.stroke();
      if (!flow && rows.length > 1) {
        ctx.lineTo(right, bottom);
        ctx.lineTo(left, bottom);
        ctx.closePath();
        const wash = ctx.createLinearGradient(0, top, 0, bottom);
        wash.addColorStop(0, '#00857830');
        wash.addColorStop(1, '#00857804');
        ctx.fillStyle = wash;
        ctx.fill();
      }
      if (rows.length <= 16 || calibration) {
        for (const row of rows) dot(ctx, color, x(row[key]), y(row[field]), calibration ? 2.2 : 3.5);
      } else {
        dot(ctx, color, right, y(rows[rows.length - 1][field]), 3.5);
      }
    }
    const checks = calibration ? result.calibration.validation ?? [] : [];
    for (const row of checks) dot(ctx, orange, x(row[key]), y(row.observed_bler), 4);
    const samples = calibration ? rows.concat(checks).sort((a,b) => a[key] - b[key]) : rows;
    return {
      inspect(px, py) {
        if (px < left - 6 || px > right + 6 || py < top - 6 || py > bottom + 6) return;
        const fraction = clamp((px - left) / (right - left), 0, 1);
        if (calibration) {
          const row = samples.reduce((a, b) => Math.abs(x(b[key]) - px) < Math.abs(x(a[key]) - px) ? b : a);
          const label = checks.includes(row) ? '独立验证' : '校准';
          return `${label} · ${row.sinr_db} dB\n误块率 ${number(row.observed_bler * 100, 3)}%\n错误帧 ${row.frame_errors} / ${row.frames}`;
        }
        const row = rows[Math.round(fraction * (rows.length - 1))];
        return `时隙 ${row.slot} · 队列 ${row.queued} 包\n到达 ${row.arrivals} · 交付 ${row.delivered} · 丢弃 ${row.dropped}`;
      },
    };
  }

  function bind(id, paint) {
    const canvas = document.getElementById(id);
    let hit;
    function render() {
      const width = canvas.clientWidth, height = canvas.clientHeight;
      if (!result || width < 120 || height < 100) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      const ctx = canvas.getContext('2d');
      ctx.scale(dpr, dpr);
      ctx.font = '11px system-ui, sans-serif';
      ctx.textBaseline = 'middle';
      hit = paint(ctx, width, height);
    }
    const observer = new ResizeObserver(() => {
      hideTip();
      render();
    });
    observer.observe(canvas);
    function inspect(event) {
      const info = hit?.inspect(event.offsetX, event.offsetY);
      if (info) showTip(event.clientX, event.clientY, info);
      else hideTip();
    }
    canvas.addEventListener('pointermove', inspect);
    canvas.addEventListener('pointerleave', hideTip);
    canvas.addEventListener('pointercancel', hideTip);
    canvas.addEventListener('click', event => {
      hit?.pick?.(event.offsetX, event.offsetY, event.pointerType === 'touch');
      inspect(event);
    });
    return render;
  }

  const drawMap = bind('topology', topology);
  const drawTraffic = bind('traffic', (ctx, w, h) => plot(ctx, w, h, false));
  const drawCalibration = bind('calibration', (ctx, w, h) => plot(ctx, w, h, true));
  window.addEventListener('scroll', hideTip, true);
  document.addEventListener('pointerdown', hideTip);
  document.addEventListener('keydown', hideTip);
  window.labCharts = {
    draw(data, selectedUser = 0, trafficMode = 'queued') {
      hideTip();
      result = data;
      selected = data.users[selectedUser] ? Number(selectedUser) : 0;
      mode = trafficMode;
      drawMap();
      drawTraffic();
      drawCalibration();
    },
    onPick(callback) { onPick = callback; },
  };
})();
