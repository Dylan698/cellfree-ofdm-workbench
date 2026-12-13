'use strict';
const $ = id => document.getElementById(id);
const all = s => [...document.querySelectorAll(s)];
const form = $('scenario');
const browser = document.documentElement.dataset.runtime === 'browser';
const narrow = matchMedia('(max-width:980px)');
const policies = {round_robin:'轮询 RR', proportional_fair:'比例公平 PF', protected_pf:'等待保护 PF'};
const power = {equal:'等功率', max_min:'Max-min', max_min_fast:'加速 Max-min'};
const fields = [...form.elements].filter(e => e.name);
const basic = {n_aps:16, n_ues:8, n_slots:160, seed:2026, n_rbs:6, max_users_per_rb:3, pilot_count:8,
  serving_aps:4, pilot_snr_db:12, arrival_rate:0.45, scheduler:'round_robin', power_policy:'equal',
  area_side_m:null, wait_threshold:16, warmup_slots:0, deadline_slots:0};
const presets = {
  basic,
  scarce:read(),
  benchmark:{...basic, n_aps:256, n_ues:128, serving_aps:12, n_slots:200, seed:32000, n_rbs:32,
    max_users_per_rb:4, pilot_count:16, pilot_snr_db:4, arrival_rate:0.8, scheduler:'proportional_fair'}
};
const titles = {basic:'入门实验', scarce:'资源受限实验', benchmark:'作品集基准', custom:'自定义实验'};
let result, comparison, reference, worker, active, precomputed = false;
let view='overview', selectedUser=0, trafficMode='queued';
const dash='—';
const fixed=(n,d=2) => Number.isFinite(n) ? n.toFixed(d) : dash;
const count=n=>n.toLocaleString('zh-CN');
const pct=n=>Number.isFinite(n) ? fixed(n*100)+'%' : dash;
const same=(a,b)=>fields.every(e=>a[e.name]===b[e.name]);
const presetFor=c=>Object.keys(presets).find(k=>same(c,presets[k])) || 'custom';
function el(tag, text, cls) {
  const node=document.createElement(tag);
  if (text!=null) node.textContent=text;
  if (cls) node.className=cls;
  return node;
}
function icon(id) {
  const ns='http://www.w3.org/2000/svg';
  const svg=document.createElementNS(ns,'svg');
  const use=document.createElementNS(ns,'use');
  svg.setAttribute('aria-hidden','true');
  use.setAttribute('href','./icons.svg#'+id);
  svg.append(use);
  return svg;
}
function button(label,action,glyph) {
  const node=el('button',label);
  node.type='button';
  if (glyph) node.prepend(icon(glyph));
  node.addEventListener('click',action);
  return node;
}
function table(headers,rows,label) {
  const wrap=el('div',null,'scroll');
  wrap.tabIndex=0;
  const t=el('table');
  t.setAttribute('aria-label',label);
  const head=t.createTHead().insertRow();
  headers.forEach(h=>head.append(el('th',h)));
  const body=t.createTBody();
  for (const cells of rows) {
    const tr=body.insertRow();
    for (const cell of cells) tr.insertCell().append(cell);
  }
  wrap.append(t);
  return wrap;
}
function details(node,pairs) {
  node.replaceChildren(...pairs.map(([name,value])=>{
    const row=el('div');
    row.append(el('dt',name),el('dd',value));
    return row;
  }));
}
function stats(id,list) {
  $(id).replaceChildren(...list.map(([title,number,unit,glyph])=>{
    const stat=el('div',null,'stat');
    const h=el('h3',title);
    h.prepend(icon(glyph));
    stat.append(h,el('b',number),el('small',unit));
    return stat;
  }));
}
function read() {
  return Object.fromEntries(fields.map(e=>[e.name,e.type==='number' ? (e.value===''?null:e.valueAsNumber) : e.value]));
}
function applyConfig(config) {
  for(const e of fields) e.value=config[e.name]??basic[e.name]??'';
  sync();
}
function capacity(c) {return Math.min(c.n_ues,c.n_rbs*c.max_users_per_rb)}
function problem(c) {
  if (c.serving_aps>c.n_aps) return '协作 AP 数不能超过接入点总数。';
  if (c.warmup_slots+c.deadline_slots>c.n_slots) return '预热和时限之和不能超过仿真时隙数。';
  const limit=Math.min(5000,Math.floor(12000000/(c.n_aps*c.n_ues)),Math.floor(6400/c.n_rbs));
  if (c.n_slots>limit) return '当前规模最多支持 '+limit+' 个时隙，请调低时隙数。';
  return '';
}
function sync() {
  const c=read();
  $('preset').value=presetFor(c);
  $('protection').hidden=c.scheduler!=='protected_pf' && form.elements.wait_threshold.validity.valid;
  $('capacity').textContent=capacity(c)+' / '+(c.n_ues||0)+' 人';
  for(const b of all('[data-budget]')) {
    const target=c.n_ues*Number(b.dataset.budget)/100;
    const blocks=Math.ceil(target/c.max_users_per_rb);
    b.disabled=!(blocks>=1 && blocks<=64);
    b.title=blocks+' 个资源块，最多 '+Math.min(c.n_ues,blocks*c.max_users_per_rb)+' 人';
    b.setAttribute('aria-pressed', String(target===capacity(c) && !b.disabled));
  }
  $('window').textContent=c.deadline_slots>0 ? '统计时隙 '+c.warmup_slots+' 至 '+(c.n_slots-c.deadline_slots)+' 到达的分组。' : '时限为 0，关闭截止统计。';
  const error=problem(c);
  $('feedback').textContent=error;
  const stale=result && (!same(c,result.config) || fields.some(e=>!e.validity.valid));
  $('download').disabled=!result||!!stale||!!active;
  $('snapshot').disabled=!result;
  $('message').hidden=!stale;
  $('notice').textContent='参数已改动，当前展示上次结果。';
  $('restore').hidden=false;
  for (const id of ['start','compare','rerun']) $(id).disabled=!!active;
  if(result) {
    $('source').textContent=stale?'待重新运行':precomputed?'预计算示例':'已完成';
    $('source').classList.toggle('stale',!!stale);
  }
}
function drawer(open) {
  if(!narrow.matches) open=false;
  const wasOpen=document.body.classList.contains('editing');
  document.body.classList.toggle('editing',open);
  $('main').inert=open;
  document.querySelector('.mast').inert=open;
  if(open) $('close-sidebar').focus();
  else if(wasOpen) $('open-sidebar').focus();
}
function notify(msg) {
  $('message').hidden=false;
  $('notice').textContent=msg;
  $('restore').hidden=!result||same(read(),result.config);
}
function draw() {
  if(result) window.labCharts.draw(result,selectedUser,trafficMode);
}
function tab(next) {
  view=next;
  for(const b of all('[data-tab]')) {
    const current=b.dataset.tab===next;
    $(b.dataset.tab).hidden=!current;
    if(current) {
      b.setAttribute('aria-current','page');
      const nav=b.parentElement;
      nav.scrollLeft+=b.getBoundingClientRect().left-nav.getBoundingClientRect().left-(nav.offsetWidth-b.offsetWidth)/2;
    } else b.removeAttribute('aria-current');
  }
  if(next==='overview'||next==='physical') draw();
}
function selectUser(index) {
  selectedUser=index;
  $('topology-user').value=String(index);
  draw();
}
function mode(next) {
  trafficMode=next;
  for(const b of all('[data-mode]')) b.setAttribute('aria-pressed',String(b.dataset.mode===next));
  const legend=$('traffic-legend');
  legend.replaceChildren();
  for(const [cls,label] of next==='queued'?[['series','时隙末待处理分组']]:[['in','到达'],['series','成功交付']]) {
    const key=el('span',label);
    key.prepend(el('i',null,cls));
    legend.append(key);
  }
  $('traffic').setAttribute('aria-label',next==='queued'?'时隙结束时的排队包数':'每时隙到达与成功交付包数');
  draw();
}

function overview() {
  const {config:c,summary:s}=result;
  stats('metrics',[
    ['系统吞吐',fixed(s.throughput_mbps,3),'Mbps','gauge'],
    ['终端吞吐 P5',fixed(s.p5_user_mbps*1000,2),'kbps','users'],
    ['交付时延 P95',fixed(s.p95_delay_ms,1),'ms','timer'],
    ['丢包率',s.arrived_packets?fixed(s.drop_rate*100):dash,'%','triangle-alert']
  ]);
  $('arrivals').textContent='共到达 '+count(s.arrived_packets)+' 包';
  const items=[['成功交付',s.delivered_packets,'delivered'],['期末排队',s.pending_packets,'queue'],
    ['队列溢出',s.queue_overflows,'overflow'],['重试用尽',s.exhausted_retries,'exhausted']];
  const stack=$('breakdown');
  stack.replaceChildren();
  stack.hidden=!s.arrived_packets;
  $('distribution').replaceChildren(...items.map(([name,n,cls])=>{
    const item=el('span',null,'key');
    const swatch=el('i',null,cls);
    item.append(swatch,name,el('strong',count(n)),pct(n/s.arrived_packets));
    if(n) {
      const segment=el('span',null,cls);
      segment.style.flexGrow=n;
      segment.title=name+' '+count(n)+' 包';
      stack.append(segment);
    }
    return item;
  }));
  const deadline=$('deadline');
  deadline.replaceChildren(icon('timer'));
  if(c.deadline_slots) {
    deadline.append(c.deadline_slots+' ms 内交付率',el('strong',pct(s.deadline_rate)),
      '· '+count(s.deadline_delivered)+' / '+count(s.cohort_arrivals)+' 包');
  } else deadline.append('截止交付统计已关闭');
  const open=button(s.zero_grant_users+' 个活跃终端未获调度',()=>tab('terminals'));
  open.append(icon('chevron-right'));
  open.className='plain';
  deadline.append(open);
  $('topology-user').replaceChildren(...result.users.map(u=>new Option('UE '+(u.ue+1),u.ue)));
  selectedUser=Math.min(selectedUser,c.n_ues-1);
  $('topology-user').value=String(selectedUser);
  archive();
}
const measures=[
  ['系统吞吐 (Mbps)','throughput_mbps',1,3],
  ['终端 P5 (kbps)','p5_user_mbps',1000,3],
  ['交付 P95 (ms)','p95_delay_ms',1,2],
  ['丢包率 (%)','drop_rate',100,2],
  ['期末排队 (包)','pending_packets',1,0],
  ['按时交付率 (%)','deadline_rate',100,2],
  ['Jain 公平指数','jain_index',1,4],
  ['零授权终端 (人)','zero_grant_users',1,0],
  ['零交付终端 (人)','zero_delivery_users',1,0],
  ['决策 P95 (ms)','decision_p95_ms',1,3]
];
function measureRows(summaries,definitions) {
  return definitions.map(([label,key,factor,digits])=>[label,...summaries.map(s=>{
    if(s[key]==null || (key==='drop_rate' && s.arrived_packets===0)) return dash;
    return fixed(s[key]*factor,digits);
  })]);
}
function archive() {
  $('reference').hidden=!(reference && same(result.config,presets.benchmark));
  if($('reference').hidden) return;
  $('archive').replaceChildren(table(['指标','当前运行','归档种子 32000','10 个种子均值'],
    measureRows([result.summary,reference.summary,reference.means],measures.slice(0,4)),'PF 等功率压力基准'),
    el('p','固定密度压力场景，归档种子 32000 至 32009，每次 200 个时隙。','muted'));
}
function comparisonPlot() {
  const plot=el('section',null,'compare-plot');
  const head=el('div',null,'row');
  const select=el('select');
  select.setAttribute('aria-label','对比指标');
  const choices=measures.filter(([,key])=>comparison.every(r=>r.summary[key]!=null &&
    (key!=='drop_rate'||r.summary.arrived_packets>0)));
  select.replaceChildren(...choices.map(([title],i)=>new Option(title,i)));
  head.append(el('h3','指标对比'),select);
  select.onchange=()=>{
    const [,key,factor,digits]=choices[Number(select.value)];
    const values=comparison.map(r=>r.summary[key]*factor);
    const peak=Math.max(...values);
    plot.replaceChildren(head,...comparison.map((r,i)=>{
      const row=el('div',null,'measure-bar');
      const track=el('div'),fill=el('i');
      fill.style.width=peak ? (100*values[i]/peak)+'%' : '0%';
      track.append(fill);
      row.append(policies[r.config.scheduler],track,el('strong',fixed(values[i],digits)));
      return row;
    }));
  };
  select.onchange();
  return plot;
}
function compareView() {
  const content=$('comparison-content');
  content.replaceChildren();
  $('paired').textContent=comparison.length===3 ? '相同拓扑、业务、信道和种子 · '+power[result.config.power_policy]+' · 等待保护阈值 '+result.config.wait_threshold+' 个时隙' : '本次只运行了 '+policies[result.config.scheduler]+'。';
  if(comparison.length!==3) return;
  const rows=measureRows(comparison.map(r=>r.summary),measures);
  rows.push(['查看单次结果',...comparison.map(r=>{
    const b=button('实验总览',()=>{
      if($('download').disabled) return notify('当前配置未运行，请先恢复参数或完成仿真。');
      applyConfig(r.config);
      present(r,comparison,precomputed,'overview');
    },'arrow-up-right');
    b.className='plain';
    return b;
  })]);
  const [rr,pf,protectedPF]=comparison.map(r=>r.summary);
  const diff=pf.throughput_mbps-rr.throughput_mbps;
  const text='PF 相较轮询的吞吐差为 '+(diff>0?'+':'')+fixed(diff,3)+' Mbps。加入等待保护后，零授权终端从 '+pf.zero_grant_users+' 人变为 '+protectedPF.zero_grant_users+' 人，零交付终端从 '+pf.zero_delivery_users+' 人变为 '+protectedPF.zero_delivery_users+' 人。';
  content.append(el('p',text,'insight'),comparisonPlot(),table(['指标',...Object.values(policies)],rows,'调度策略对比'),
    el('p','单种子实验 · 零授权和零交付仅统计有业务的终端。缺失值表示未启用、样本不足或没有实测计时。','muted'));
}
function terminals() {
  const s=result.summary;
  stats('fairness',[
    ['Jain 公平指数',fixed(s.jain_index,3),'','gauge'],['零授权终端',s.zero_grant_users,'人','clock-3'],
    ['零交付终端',s.zero_delivery_users,'人','package-open'],['用户 NMSE P95',fixed(s.user_nmse_p95,3),'','activity']
  ]);
  const key=$('sort').value;
  const sign=['ue','throughput_mbps'].includes(key)?1:-1;
  const rows=[...result.users].sort((a,b)=>sign*(a[key]-b[key])).map(u=>{
    const b=button('UE '+(u.ue+1),()=>{tab('overview');selectUser(u.ue)},'focus');
    b.className='plain';
    b.title='查看服务关联';
    return [b,fixed(u.throughput_mbps*1000,2),u.grants+' / '+u.eligible_slots,pct(u.grants/u.eligible_slots),
      u.max_wait_slots,u.delivered,u.dropped,u.queued,fixed(u.csi_nmse,3)];
  });
  $('user-list').replaceChildren(table(['终端','吞吐 (kbps)','授权 / 有包时隙','获调度率','最长未授权 (ms)','交付','丢包','待处理','NMSE'],rows,'终端明细'));
}

const outcomes={direct:'直接成功',retried:'重传成功',drop_queue:'队列溢出',drop_attempts:'重试用尽'};
const events={arrival:'到达',attempt:'发送',retry:'待重传',delivered:'交付',drop_queue:'队列溢出',drop_attempts:'重试用尽'};
function packets(reset=false) {
  const info=result.trace_info;
  const groups=new Map();
  for(const event of result.trace) {
    const id=event.ue+'-'+event.packet;
    if(!groups.has(id)) groups.set(id,[]);
    groups.get(id).push(event);
  }
  if(reset) {
    const options=Object.keys(outcomes).filter(k=>info.outcomes[k]>0);
    $('outcome').replaceChildren(new Option('全部结局','all'),...options.map(k=>new Option(outcomes[k]+' · '+info.outcomes[k],k)));
    $('outcome').disabled=!groups.size;
  }
  $('sample').textContent=groups.size ?
    '完整样本 '+info.sampled_packets+' 包 / 已结束 '+count(info.completed_packets)+' 包 · '+info.event_count+' 条事件 · 按结局抽样' :
    '暂无已经交付或丢弃的完整分组。';
  const list=el('div'),detail=el('div');
  list.id='samples';
  detail.id='events';
  $('packet-list').replaceChildren(list,detail);
  for(const group of groups.values()) {
    const first=group[0],last=group.at(-1);
    const outcome=last.event==='delivered'?(last.attempt===1?'direct':'retried'):last.event;
    if($('outcome').value!=='all'&&$('outcome').value!==outcome) continue;
    const label='UE '+(first.ue+1)+' · 包 '+first.packet;
    const btn=button(label,()=>{
      for(const b of list.children) b.setAttribute('aria-pressed',String(btn===b));
      const tl=el('ol');
      for(const ev of group) {
        const li=el('li');
        li.append(el('span','时隙 '+ev.slot),el('strong',events[ev.event]));
        if(ev.attempt) li.append(el('span','第 '+ev.attempt+' 次 · RB '+ev.rb));
        if(ev.sinr_db!=null) li.append(el('span','SINR '+fixed(ev.sinr_db)+' dB'));
        tl.append(li);
      }
      detail.replaceChildren(el('h3',label+' · '+outcomes[outcome]+' · '+(last.slot-first.slot+1)+' ms'),tl);
    });
    btn.append(el('small',outcomes[outcome]));
    list.append(btn);
  }
  list.firstElementChild?.click();
}
function physical() {
  const {summary:s,calibration:k}=result;
  $('calibration-note').textContent=k.calibration.length+' 个校准点 · '+k.validation.length+' 个独立验证点';
  details($('radio'),[
    ['平均信干噪比 (dB)',fixed(s.mean_sinr_db)],['全网信道误差 NMSE',fixed(s.csi_nmse,5)],
    ['归一化平均发射功率',fixed(s.mean_tx_power,4)],['发送尝试 / 重传',count(s.attempts)+' / '+count(s.retransmissions)],
    ['每终端平均队长 (包)',fixed(s.mean_queue_packets)],['负载 (bit)',k.waveform.payload_bits]
  ]);
  details($('runtime'),[
    ['计算环境',precomputed?'预计算示例':browser?'浏览器 Pyodide':'本机 Python'],
    ['仿真耗时 (s)',fixed(s.runtime_seconds,3)],['决策 P50 (ms)',fixed(s.decision_p50_ms,3)],
    ['决策 P95 (ms)',fixed(s.decision_p95_ms,3)],['决策 P99 (ms)',fixed(s.decision_p99_ms,3)],
    ['每秒仿真时隙',s.runtime_seconds?fixed(result.config.n_slots/s.runtime_seconds,1):dash]
  ]);
}
function present(current,runs,example,next) {
  result=current;
  comparison=runs;
  precomputed=example;
  const c=current.config;
  const base=presetFor(c);
  $('name').textContent=titles[base];
  $('scenario-summary').textContent=c.n_aps+' AP · '+c.n_ues+' UE · '+c.n_slots+' 时隙 · '+policies[c.scheduler]+' / '+power[c.power_policy]+' · 种子 '+c.seed;
  $('empty').hidden=true;
  $('workspace').hidden=false;
  overview();
  compareView();
  terminals();
  packets(true);
  physical();
  tab(next);
  sync();
}

function browserRun(payload,signal) {
  worker??=new Worker('./runtime/browser-worker.js?v=2');
  return new Promise((resolve,reject)=>{
    function fail(message) {
      worker.terminate();
      worker=null;
      finish({error:message});
    }
    const timeout=setTimeout(()=>fail('计算超时，请减少时隙或资源块。'),180000);
    const cancel=()=>fail('已停止运行。');
    function finish(data) {
      clearTimeout(timeout);
      signal.removeEventListener('abort',cancel);
      if(data.error) reject(new Error(data.error));
      else resolve(data.result);
    }
    signal.addEventListener('abort',cancel,{once:true});
    worker.onerror=()=>fail('计算线程加载失败，请检查网络后重试。');
    worker.onmessage=({data})=>finish(data);
    worker.postMessage(payload);
  });
}
async function localRun(payload,signal) {
  const response=await fetch('/api/run',{method:'POST',headers:{'Content-Type':'application/json'},body:payload,signal});
  const json=await response.json();
  if(!response.ok) throw new Error(json.error||'本机计算失败。');
  return json;
}
async function run(multiple) {
  if(active) return;
  if(!form.checkValidity()||problem(read())) {
    drawer(true);
    form.reportValidity();
    sync();
    return;
  }
  const c=read();
  const jobs=multiple?Object.keys(policies):[c.scheduler];
  active=new AbortController();
  drawer(false);
  window.scrollTo(0,0);
  sync();
  $('workspace').setAttribute('aria-busy','true');
  $('progress').hidden=false;
  const runs=[];
  let issue;
  try {
    for(const scheduler of jobs) {
      const task=JSON.stringify({...c,scheduler});
      $('phase').textContent=(browser&&!worker?'首次加载计算环境 · ':'正在计算 · ')+policies[scheduler]+'  '+(runs.length+1)+' / '+jobs.length;
      const r=await (browser?browserRun:localRun)(task,active.signal);
      if(active.signal.aborted) throw new Error('已停止运行。');
      runs.push(r);
    }
    present(runs.find(r=>r.config.scheduler===c.scheduler),runs,false,multiple?'comparison':'overview');
  } catch(error) {
    issue=active.signal.aborted?(browser?'已停止仿真。':'已停止等待。本机当前计算可能仍在收尾。'):
      error instanceof TypeError?'计算连接失败，请检查服务或网络。':error.message;
  } finally {
    active=null;
    $('progress').hidden=true;
    $('workspace').setAttribute('aria-busy','false');
    sync();
    if(issue) notify(issue);
  }
}
function modal(title,...nodes) {
  $('modal-title').textContent=title;
  $('modal-body').replaceChildren(...nodes);
  $('modal').showModal();
}
function snapshot() {
  const c=result.config,dl=el('dl');
  details(dl,[
    ['接入点 / 终端',c.n_aps+' / '+c.n_ues],['区域边长',fixed(result.topology.area_side_m,1)+' m'],
    ['时隙 / 随机种子',c.n_slots+' / '+c.seed],['调度 / 功率',policies[c.scheduler]+' / '+power[c.power_policy]],
    ['等待保护阈值',c.wait_threshold+' 个时隙'],['协作接入点 / 导频数',c.serving_aps+' / '+c.pilot_count],
    ['资源块 × 每块人数',c.n_rbs+' × '+c.max_users_per_rb],['导频信噪比',c.pilot_snr_db+' dB'],
    ['业务量',c.arrival_rate+' 包 / UE / 时隙'],['队列容量 / 最多发送',c.queue_capacity+' 包 / '+c.max_attempts+' 次'],
    ['预热 / 交付时限',c.deadline_slots?c.warmup_slots+' / '+c.deadline_slots+' ms':'关闭'],['结果指纹',result.fingerprint]
  ]);
  modal('本次结果的运行参数',dl);
}
function download(name,data,type) {
  const url=URL.createObjectURL(new Blob([data],{type}));
  const a=el('a');
  a.href=url;
  a.download='cellfree-'+result.config.seed+'-'+result.fingerprint.slice(0,8)+'-'+name;
  a.click();
  setTimeout(()=>URL.revokeObjectURL(url),5000);
  $('modal').close();
}
function csv(rows) {
  const keys=Object.keys(rows[0]);
  return '\uFEFF'+[keys.join(','),...rows.map(row=>keys.map(k=>JSON.stringify(row[k]??'')).join(','))].join('\r\n');
}
function exportsForRun() {
  const list=[
    button('本次完整结果 · JSON',()=>download('run.json',JSON.stringify(result,null,2),'application/json'),'file-json'),
    button('逐终端明细 · CSV',()=>download('users.csv',csv(result.users.map(u=>({...u,ue_display:u.ue+1}))),'text/csv;charset=utf-8'),'file-spreadsheet'),
    button('逐时隙统计 · CSV',()=>download('slots.csv',csv(result.slots),'text/csv;charset=utf-8'),'file-spreadsheet')
  ];
  if(comparison.length===3) list.unshift(
    button('三种调度对比 · CSV',()=>download('comparison.csv',csv(comparison.map(r=>({...r.config,...r.summary}))),'text/csv;charset=utf-8'),'file-spreadsheet'),
    button('三次完整实验 · JSON',()=>download('comparison.json',JSON.stringify({config:result.config,runs:comparison}),'application/json'),'file-json'));
  modal('导出结果',el('p',$('source').textContent+' · '+$('scenario-summary').textContent),...list);
}
async function importConfig() {
  const file=$('file').files[0];
  $('file').value='';
  if(!file) return;
  const previous=read();
  try {
    if(file.size>15000000) throw new Error();
    const data=JSON.parse(await file.text());
    const config=data.config??data;
    if(!config||Object.keys(basic).some(k=>!(k in config)&&!['wait_threshold','warmup_slots','deadline_slots','area_side_m'].includes(k))) throw new Error();
    for(const [k,v] of Object.entries(config)) {
      if(['queue_capacity','max_attempts','trace_limit'].includes(k)&&v===({queue_capacity:32,max_attempts:4,trace_limit:100})[k]) continue;
      if(!Object.hasOwn(basic,k)) throw new Error();
      if(k==='area_side_m'&&v===null) continue;
      if((k==='scheduler'||k==='power_policy')?typeof v!=='string':!Number.isFinite(v)) throw new Error();
    }
    applyConfig(config);
    if(!form.checkValidity()||problem(read())) throw new Error();
    $('feedback').textContent='已载入配置 · '+file.name;
  } catch {
    applyConfig(previous);
    $('feedback').textContent='配置不完整或超出实验台范围，请检查导出的 JSON。';
  }
}
function help() {
  const definitions=[
    ['发送名额与授权','一个时隙是 1 ms。名额由资源块数与每块容纳人数决定，每人每个时隙最多发送一次。获得授权表示有机会发包。'],
    ['调度策略','轮询按顺序分配机会。比例公平兼顾当前预计传输成功率和历史服务量。等待保护会优先考虑连续等待达到阈值的终端，名额不足时仍可能延后。'],
    ['吞吐与公平性','吞吐只累计有效负载。P5 是所有终端吞吐的第 5 百分位，包含零交付终端。Jain 指数越接近 1，终端吞吐越均匀。'],
    ['队列与时延','交付时延 P95 只统计成功送达的包。丢包率用队列溢出与重试用尽的数量除以到达量，结束时仍在排队的包单独列出。'],
    ['按时交付率','分母是预热后、且有足够追踪时间的全部到达包。到达当个时隙计为第 1 ms。预热只用于截止统计，其余指标覆盖整个仿真时段。'],
    ['信道和计算','NMSE 衡量信道估计误差。仿真采用块平坦信道、固定编码、理想同步的 OFDM 校准与简化重传。决策耗时只计调度和功控。结果用于模型内对比。']
  ];
  modal('指标说明',...definitions.flatMap(([title,text])=>[el('h3',title),el('p',text)]));
}

form.addEventListener('submit',e=>{e.preventDefault();void run(false)});
form.addEventListener('input',e=>{if(e.target.name) sync()});
form.addEventListener('invalid',e=>{
  const details=e.target.closest('details');
  if(details) details.open=true;
  if(e.target.name==='wait_threshold') $('protection').hidden=false;
},true);
$('preset').onchange=()=>{if(presets[$('preset').value]) applyConfig(presets[$('preset').value])};
$('reset').onclick=()=>applyConfig(presets.scarce);
$('restore').onclick=()=>applyConfig(result.config);
$('import').onclick=()=>$('file').click();
$('file').onchange=importConfig;
$('download').onclick=exportsForRun;
$('snapshot').onclick=snapshot;
$('help').onclick=help;
$('dismiss').onclick=()=>$('modal').close();
$('open-sidebar').onclick=()=>drawer(true);
$('close-sidebar').onclick=()=>drawer(false);
narrow.addEventListener('change',()=>drawer(false));
document.addEventListener('keydown',e=>{if(e.key==='Escape' && !$('modal').open) drawer(false)});
document.addEventListener('pointerdown',e=>{
  if(document.body.classList.contains('editing') && e.clientX>$('sidebar').getBoundingClientRect().right) drawer(false);
});
for(const b of all('[data-budget]')) b.onclick=()=>{
  const c=read();
  form.elements.n_rbs.value=Math.ceil(c.n_ues*Number(b.dataset.budget)/100/c.max_users_per_rb);
  sync();
};
for(const b of all('[data-tab]')) b.onclick=()=>tab(b.dataset.tab);
for(const b of all('[data-mode]')) b.onclick=()=>mode(b.dataset.mode);
$('topology-user').onchange=e=>selectUser(Number(e.target.value));
window.labCharts.onPick(selectUser);
$('sort').onchange=terminals;
$('outcome').onchange=()=>packets();
$('compare').onclick=$('rerun').onclick=()=>run(true);
$('cancel').onclick=()=>active?.abort();

async function init() {
  sync();
  mode('queued');
  $('portfolio').hidden=!browser;
  $('service').textContent=browser?'浏览器计算':'本机计算';
  try {
    const data=await (await fetch('./example.json?v=2')).json();
    reference=data.benchmark;
    presets.benchmark={...basic,...reference.config};
    if(!result&&!active) present(data.runs[1],data.runs,true,'overview');
    else if(result) archive();
  } catch (error) {
    console.error(error);
    if(!result) $('empty').textContent='示例未加载，可直接运行仿真。';
  }
}
void init();
