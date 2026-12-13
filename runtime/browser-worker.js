const pyodideUrl = 'https://cdn.jsdelivr.net/pyodide/v0.27.7/full/';
const projectPath = '/project';
const runtimeFiles = [
  'cellfree_ofdm_system/__init__.py',
  'cellfree_ofdm_system/simulation.py',
  'cellfree_ofdm_system/scheduler.py',
  'cellfree_ofdm_system/channel.py',
  'cellfree_ofdm_system/link.py',
  'cellfree_ofdm_system/calibration.json',
  'cellfree_ofdm_system/workbench_config.py',
  'ofdm_communication_platform/ofdm_core.py',
];

let startup;

async function initialize() {
  if (!self.loadPyodide) importScripts(`${pyodideUrl}pyodide.js`);
  const python = await self.loadPyodide({ indexURL: pyodideUrl });
  const assets = runtimeFiles.map(async file => {
    const response = await fetch(new URL(file + self.location.search, self.location.href));
    if (!response.ok) throw new Error(`无法加载仿真资源 ${file}（${response.status}）`);
    const folder = file.slice(0, file.lastIndexOf('/'));
    python.FS.mkdirTree(`${projectPath}/${folder}`);
    python.FS.writeFile(`${projectPath}/${file}`, new Uint8Array(await response.arrayBuffer()));
  });
  await Promise.all([python.loadPackage('numpy'), ...assets]);
  const run = python.runPython(`
import json
import sys

sys.path.insert(0, '/project')
from cellfree_ofdm_system.simulation import run_simulation
from cellfree_ofdm_system.workbench_config import parse_config

def run_config(payload):
    try:
        config = parse_config(payload)
    except (ValueError, TypeError) as exc:
        return json.dumps({'error': str(exc)}, ensure_ascii=False)
    return json.dumps({'result': run_simulation(config)}, ensure_ascii=False, allow_nan=False)

run_config
`);
  return { python, run };
}

self.onmessage = async ({ data }) => {
  if (!startup) {
    startup = initialize().catch(error => {
      startup = undefined;
      throw error;
    });
  }
  try {
    const { run } = await startup;
    self.postMessage(JSON.parse(run(data)));
  } catch (error) {
    console.error(error);
    self.postMessage({ error: '浏览器仿真加载或计算失败，请检查网络后重试。' });
  }
};
