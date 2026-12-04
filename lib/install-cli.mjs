/**
 * 绿色便携安装/更新/卸载/自检工具（Windows 锁安全）。
 *
 * 设计缘由：
 * - Antigravity 在 Windows 上扫描插件 sidecars/ 时会跳过 Junction / Symlink，因此默认采用
 *   实体目录拷贝安装至 ~/.gemini/config/plugins/agy-smart-title；
 * - 更新时旧 Sidecar 进程可能占用插件子目录作为 CWD，因此就地覆盖文件，并仅通过带内部安全
 *   令牌的 /internal/restart 握手请求旧 Sidecar 优雅退出，绝不按可能复用的裸 PID 盲杀进程；
 * - 卸载 --link 链接安装时仅移除链接本身，绝不沿链接触碰源仓库文件。
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_ID, getDataPaths, readJsonSafe, resolveAppDataDir } from './paths.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGINS_DIR = join(homedir(), '.gemini', 'config', 'plugins');
const TARGET_DIR = join(PLUGINS_DIR, PLUGIN_ID);

const COPY_ITEMS = ['plugin.json', 'agy-market.json', 'hooks.json', 'mcp_config.json', 'package.json', 'LICENSE', 'README.md', 'README.en.md', 'CHANGELOG.md', 'assets', 'hooks', 'lib', 'mcp', 'sidecars', 'skills'];

function resolveInstalledDataPaths(env = process.env) {
  if ((env.AGY_SMART_TITLE_DATA_DIR || '').trim() || (env.PLUGIN_DATA || '').trim()) {
    return getDataPaths(env);
  }
  const dataDir = join(resolveAppDataDir(env), 'plugin_data', PLUGIN_ID);
  return getDataPaths({ ...env, AGY_SMART_TITLE_DATA_DIR: dataDir });
}

function notifySidecarRestart(runtime) {
  if (!runtime || !Number.isInteger(runtime.port) || !runtime.wakeToken) {
    return Promise.resolve(false);
  }
  return new Promise((resolvePromise) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port: runtime.port,
      path: '/internal/restart',
      method: 'POST',
      headers: { 'x-wake-token': runtime.wakeToken, 'Content-Length': 0 },
    }, (res) => {
      res.resume();
      res.on('end', () => resolvePromise(res.statusCode === 200));
    });
    req.on('error', () => resolvePromise(false));
    req.setTimeout(800, () => {
      req.destroy();
      resolvePromise(false);
    });
    req.end();
  });
}

async function restartRunningSidecarIfAny(paths = resolveInstalledDataPaths(), notifyImpl = notifySidecarRestart) {
  const runtime = readJsonSafe(paths.runtimePath, null);
  if (!runtime?.port || !runtime?.wakeToken) return false;
  const graceful = await notifyImpl(runtime);
  if (graceful) {
    console.log(`已通知旧 Sidecar (PID ${runtime.pid || 'unknown'}) 优雅重载。`);
  }
  return graceful;
}

const OWNED_DATA_FILES = [
  'config.json',
  'state.json',
  'sidecar-runtime.json',
  'models-cache.json',
  'activity.jsonl',
  'main-model-reminders.json',
];
const OWNED_DATA_DIRS = ['queue', 'reminders'];

function isDefaultPluginDataDir(dataDir, env = process.env) {
  try {
    const target = existsSync(dataDir) ? realpathSync(dataDir) : resolve(String(dataDir || ''));
    const expected = resolve(join(resolveAppDataDir(env), 'plugin_data', PLUGIN_ID));
    const realExpected = existsSync(expected) ? realpathSync(expected) : expected;
    return process.platform === 'win32'
      ? target.toLowerCase() === realExpected.toLowerCase()
      : target === realExpected;
  } catch {
    return false;
  }
}

/**
 * 校验待清理的数据目录是否属于本插件：
 * - 默认目录 `<appDataDir>/plugin_data/agy-smart-title` 确认归属；
 * - 自定义环境变量目录要求存在插件专属标记文件（sidecar-runtime.json），且仅逐项清理明确属于本插件的文件，绝不盲目递归删整棵目录。
 */
export function isSafePluginDataDir(dataDir, env = process.env) {
  const target = resolve(String(dataDir || ''));
  if (!target) return false;
  const home = resolve(homedir());
  if (target === home || target === dirname(target)) return false;
  if (isDefaultPluginDataDir(target, env)) return true;

  const rt = readJsonSafe(join(target, 'sidecar-runtime.json'), null);
  return Boolean(rt && typeof rt.instanceToken === 'string' && Number.isInteger(rt.port));
}

function purgePluginDataSafely(dataDir, env = process.env) {
  if (!existsSync(dataDir)) return;
  if (!isSafePluginDataDir(dataDir, env)) {
    throw new Error(`拒绝清理未确认归属的目录：${dataDir}`);
  }
  for (const f of OWNED_DATA_FILES) {
    const p = join(dataDir, f);
    if (existsSync(p)) rmSync(p, { force: true });
  }
  for (const d of OWNED_DATA_DIRS) {
    const p = join(dataDir, d);
    if (existsSync(p)) rmSync(p, { recursive: true, force: true });
  }
  // 仅当目录已完全为空时才移除外壳目录，避免误伤自定义目录中的用户其他文件
  try {
    if (readdirSync(dataDir).length === 0) rmdirSync(dataDir);
  } catch {}
}

function waitForSidecarExit(runtime, maxWaitMs = 3500) {
  if (!runtime?.port || !runtime?.wakeToken) return Promise.resolve();
  const deadline = Date.now() + maxWaitMs;
  const probe = () => new Promise((res) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port: runtime.port,
      path: '/logo.svg',
      method: 'HEAD',
    }, (r) => {
      r.resume();
      r.on('end', () => res(true));
    });
    req.on('error', () => res(false));
    req.setTimeout(200, () => { req.destroy(); res(false); });
    req.end();
  });
  return (async () => {
    while (Date.now() < deadline) {
      const alive = await probe();
      if (!alive) return;
      await new Promise((r) => setTimeout(r, 150));
    }
  })();
}

function removeSymlinkOrJunction(linkPath) {
  try {
    unlinkSync(linkPath);
  } catch {
    // Windows Directory Junction 需使用 rmdirSync 移除重解析点本身（绝不递归删除源目录内容）
    rmdirSync(linkPath);
  }
}

export async function uninstallPlugin({
  targetDir = TARGET_DIR,
  paths = resolveInstalledDataPaths(),
  purgeData = false,
  notifyImpl = notifySidecarRestart,
  env = process.env,
} = {}) {
  if (existsSync(targetDir)) {
    const isLink = lstatSync(targetDir).isSymbolicLink();
    if (isLink) {
      // 链接模式只拔除链接本身，绝不沿链接触碰源仓库里的文件
      removeSymlinkOrJunction(targetDir);
      console.log(`已解除插件链接：${targetDir}`);
    } else {
      // 实体目录：先移走 plugin.json 阻止宿主自动重启，再发暗号请 Sidecar 优雅退出并等待其真正停稳
      const runtime = readJsonSafe(paths.runtimePath, null);
      try { rmSync(join(targetDir, 'plugin.json'), { force: true }); } catch {}
      const signaled = await restartRunningSidecarIfAny(paths, notifyImpl);
      if (signaled && runtime) await waitForSidecarExit(runtime, 3500);
      rmSync(targetDir, { recursive: true, force: true });
      console.log(`已移除插件目录：${targetDir}`);
    }
  } else {
    console.log(`插件未安装：${targetDir}`);
  }

  if (purgeData && existsSync(paths.dataDir)) {
    purgePluginDataSafely(paths.dataDir, env);
    console.log(`已清理插件配置与状态数据：${paths.dataDir}`);
  } else if (existsSync(paths.dataDir)) {
    console.log(`用户配置目录已保留：${paths.dataDir}（如需一并清理请加 --purge-data）`);
  }
}

async function cmdInstall(args) {
  const useLink = args.includes('--link');
  mkdirSync(PLUGINS_DIR, { recursive: true });

  if (useLink) {
    if (existsSync(TARGET_DIR)) {
      if (lstatSync(TARGET_DIR).isSymbolicLink()) removeSymlinkOrJunction(TARGET_DIR);
      else rmSync(TARGET_DIR, { recursive: true, force: true });
    }
    symlinkSync(REPO_ROOT, TARGET_DIR, process.platform === 'win32' ? 'junction' : 'dir');
    console.log(`已以链接模式安装：${TARGET_DIR} -> ${REPO_ROOT}`);
    return;
  }

  // 若先前是链接则先解除链接；若已是实体目录则直接就地覆盖，避免 Windows CWD EPERM
  if (existsSync(TARGET_DIR) && lstatSync(TARGET_DIR).isSymbolicLink()) {
    removeSymlinkOrJunction(TARGET_DIR);
  }
  mkdirSync(TARGET_DIR, { recursive: true });
  for (const item of COPY_ITEMS) {
    const src = join(REPO_ROOT, item);
    if (existsSync(src)) {
      cpSync(src, join(TARGET_DIR, item), { recursive: true, force: true });
    }
  }
  console.log(`已同步安装实体目录：${TARGET_DIR}`);
  await restartRunningSidecarIfAny();
}

function sanitizeRuntimeForStatus(runtime) {
  if (!runtime || typeof runtime !== 'object') return null;
  return {
    pid: runtime.pid,
    port: runtime.port,
    startedAt: runtime.startedAt,
  };
}

function cmdStatus() {
  const installed = existsSync(TARGET_DIR);
  const paths = resolveInstalledDataPaths();
  const runtime = readJsonSafe(paths.runtimePath, null);
  console.log(JSON.stringify({
    pluginId: PLUGIN_ID,
    repoRoot: REPO_ROOT,
    targetDir: TARGET_DIR,
    installed,
    isLink: installed ? lstatSync(TARGET_DIR).isSymbolicLink() : false,
    dataDir: paths.dataDir,
    hasConfig: existsSync(paths.configPath),
    hasRuntime: existsSync(paths.runtimePath),
    runtime: sanitizeRuntimeForStatus(runtime),
  }, null, 2));
}

const isCliEntry = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isCliEntry) {
  const [action = 'status', ...rest] = process.argv.slice(2);
  if (action === 'install') await cmdInstall(rest);
  else if (action === 'uninstall' || action === 'remove') await uninstallPlugin({ purgeData: rest.includes('--purge-data') });
  else if (action === 'status') cmdStatus();
  else {
    console.error('用法: node lib/install-cli.mjs <install [--link] | uninstall [--purge-data] | status>');
    process.exit(1);
  }
}
