// 基准测试托管后端进程管理器：负责独占启动目标后端、测量冷启动至 /api/ready 就绪耗时、
// 周期性采样进程峰值常驻内存（RSS，MiB）、执行外部压测回调并在结束时可靠回收子进程。
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { requestJson } from './http.mjs';

const exec = promisify(execFile);

/** 读取指定 PID 当前常驻内存（MiB）：Linux 读 /proc/<pid>/status 的 VmRSS，Windows 查 WorkingSet64 */
async function readRss(pid) {
  if (process.platform === 'linux') {
    const status = await readFile(`/proc/${pid}/status`, 'utf8');
    const rss = /^VmRSS:\s+(\d+) kB$/m.exec(status);
    return rss ? Number(rss[1]) / 1024 : null;
  }
  if (process.platform === 'win32') {
    const { stdout } = await exec('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `(Get-Process -Id ${pid} -ErrorAction Stop).WorkingSet64`,
    ], { windowsHide: true, timeout: 2000, maxBuffer: 4096 });
    const bytes = Number(stdout.trim());
    return bytes > 0 ? bytes / (1024 ** 2) : null;
  }
  return null;
}

/** 优雅终止托管子进程：先发送默认终止信号等待 5s，超时未退出则升级 SIGKILL 再等待 2s */
async function closeChild(child) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  const exited = once(child, 'exit').then(() => true, () => true);
  const timeout = new AbortController();
  child.kill();
  try {
    if (await Promise.race([exited, delay(5000, false, { signal: timeout.signal })])) return;
    child.kill('SIGKILL');
    await Promise.race([exited, delay(2000)]);
  } finally {
    timeout.abort();
  }
}

/**
 * 托管启动单个后端并运行压测套件：
 * 1) 预检目标地址无现存服务，防止误测外部进程或污染启动时间；
 * 2) 启动子进程并开启 1s 定时 RSS 采样（单飞行防重入）；
 * 3) 轮询 `/api/ready` 直至 200 记录 startupMs，执行 `run(target, settings)`，最后确保清理定时器与子进程。
 */
export async function benchmarkProcess(target, settings, run) {
  const { launch, baseUrl } = target;
  // 启动前先探测 /api/ready，若端口已有响应则立即拒测，确保本次测量完全归属新建托管进程
  let preexisting = false;
  try {
    const result = await fetch(new URL('/api/ready', baseUrl), {
      redirect: 'manual',
      signal: AbortSignal.timeout(1000),
    });
    preexisting = true;
    await result.body?.cancel();
  } catch { /* An unused address does not accept HTTP yet. */ }
  if (preexisting) return { startupMs: null, peakRssMiB: null, workloads: {}, error: 'Target URL already has a responder.' };

  const started = performance.now();
  const child = spawn(launch.command, launch.args, {
    cwd: launch.cwd,
    env: { ...process.env, ...launch.env },
    stdio: 'ignore',
    windowsHide: true,
  });
  let failed = false;
  child.on('error', () => { failed = true; });
  let startupMs = null;
  let peakRssMiB = null;
  let workloads = {};
  let error;
  let reading;
  // 单飞行采样器：防止前一次 PowerShell/proc 采样未完成时定时器重入导致并发堆积
  const sample = () => {
    if (!reading && child.pid) {
      reading = readRss(child.pid).then(value => {
        if (value !== null && Number.isFinite(value)) peakRssMiB = Math.max(peakRssMiB ?? 0, value);
      }).catch(() => {}).finally(() => { reading = undefined; });
    }
    return reading;
  };
  const timer = setInterval(sample, 1000);
  try {
    // 轮询 /api/ready 等待服务进入就绪状态，同时检测子进程是否提前异常退出或超时
    while (!failed && child.exitCode === null && child.signalCode === null &&
           performance.now() - started < settings.startupTimeoutMs) {
      const status = await requestJson(target, { path: '/api/ready', timeoutMs: Math.min(settings.timeoutMs, 1000) })
        .then(response => response.status, () => null);
      if (!failed && child.exitCode === null && child.signalCode === null && status === 200) {
        startupMs = performance.now() - started;
        break;
      }
      await delay(150);
    }
    if (startupMs === null) {
      error = failed || child.exitCode !== null || child.signalCode !== null
        ? 'Backend exited during startup.' : 'Backend did not become ready before the startup timeout.';
    } else {
      void sample();
      workloads = await run(target, settings);
      await sample();
      if (peakRssMiB === null) error = 'Resident memory could not be measured on this host.';
    }
  } catch {
    error = 'Backend workload could not be completed.';
  } finally {
    // 先停定时器并等待在途 RSS 采样结束，再关闭被测子进程，避免残留子进程或采样报错
    clearInterval(timer);
    await reading;
    await closeChild(child);
  }
  return {
    startupMs: startupMs === null ? null : Number(startupMs.toFixed(3)),
    peakRssMiB: peakRssMiB === null ? null : Number(peakRssMiB.toFixed(3)),
    workloads,
    ...(error ? { error } : {}),
  };
}
