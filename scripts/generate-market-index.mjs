#!/usr/bin/env node
/**
 * 生成符合 DeepSeek Harness (DSH) 官方 Format-1 规范的插件市场静态索引站。
 *
 * 输出内容（默认目录 market-site/）：
 *   - index.json                           Format-1 插件市场索引
 *   - icons/dsh-plugin-scu-urp.svg         相对路径插件图标
 *   - index.html                           简洁订阅与安装引导页
 *   - .nojekyll                            禁用 GitHub Pages Jekyll 处理
 *
 * 用法：
 *   node scripts/generate-market-index.mjs [--output market-site/index.json] [--stars <num>] [--skip-npm-check]
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const PAGES_BASE_URL = 'https://ar-26710-1.github.io/dsh-plugin-scu-urp';
const INDEX_PUBLIC_URL = `${PAGES_BASE_URL}/index.json`;
const REPO_HTTPS_URL = 'https://github.com/AR-26710-1/dsh-plugin-scu-urp';
const HOMEPAGE_URL = `${REPO_HTTPS_URL}#readme`;
const DEFAULT_DSH_ENGINE = '>=0.3.0-rc.2';

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;

function parseArgs(argv) {
  let output = path.join(REPO_ROOT, 'market-site', 'index.json');
  let stars = null;
  let skipNpmCheck = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--output' && argv[i + 1]) {
      output = path.resolve(process.cwd(), argv[i + 1]);
      i += 1;
    } else if (arg === '--stars' && argv[i + 1] !== undefined) {
      const parsed = Number(argv[i + 1]);
      if (Number.isInteger(parsed) && parsed >= 0) {
        stars = parsed;
      }
      i += 1;
    } else if (arg === '--skip-npm-check') {
      skipNpmCheck = true;
    }
  }

  if (stars === null && process.env.GITHUB_STARS !== undefined && process.env.GITHUB_STARS.trim() !== '') {
    const envStars = Number(process.env.GITHUB_STARS.trim());
    if (Number.isInteger(envStars) && envStars >= 0) {
      stars = envStars;
    }
  }

  return { output, stars, skipNpmCheck };
}

function runGit(args) {
  return execFileSync('git', args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function parseSemver(version) {
  const m = SEMVER_RE.exec(version);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

function compareSemverDesc(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return b.localeCompare(a);
  if (pa.major !== pb.major) return pb.major - pa.major;
  if (pa.minor !== pb.minor) return pb.minor - pa.minor;
  if (pa.patch !== pb.patch) return pb.patch - pa.patch;
  if (pa.prerelease.length === 0 && pb.prerelease.length > 0) return -1;
  if (pa.prerelease.length > 0 && pb.prerelease.length === 0) return 1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return 1;
    if (ib === undefined) return -1;
    const na = /^\d+$/.test(ia);
    const nb = /^\d+$/.test(ib);
    if (na && nb) {
      const diff = Number(ib) - Number(ia);
      if (diff !== 0) return diff;
    } else if (na !== nb) {
      return na ? 1 : -1;
    } else if (ia !== ib) {
      return ib.localeCompare(ia);
    }
  }
  return 0;
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function readGitPackageJson(ref) {
  try {
    const raw = runGit(['show', `${ref}:package.json`]);
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function resolveCommitAndTimestamp(ref) {
  const out = runGit(['log', '-1', '--format=%H %ct', ref]);
  const [commit, tsRaw] = out.split(/\s+/);
  const publishTimestamp = Number(tsRaw);
  if (!COMMIT_RE.test(commit || '') || !Number.isInteger(publishTimestamp) || publishTimestamp < 0) {
    throw new Error(`无法解析引用 ${ref} 的 commit SHA 或时间戳：${out}`);
  }
  return { commit, publishTimestamp };
}

async function fetchNpmPublishedVersions(pkgName) {
  const url = `https://registry.npmjs.org/${encodeURIComponent(pkgName)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) {
      return new Map();
    }
    const data = await res.json();
    const versions = data && typeof data.versions === 'object' ? data.versions : {};
    const times = data && typeof data.time === 'object' ? data.time : {};
    const result = new Map();
    for (const [ver, meta] of Object.entries(versions)) {
      if (!SEMVER_RE.test(ver)) continue;
      if (!meta || typeof meta !== 'object') continue;
      if (meta.deprecated) continue;
      if (meta.private === true) continue;
      if (!meta.dsh || !meta.dsh.bundle) continue;
      let ts = null;
      if (typeof times[ver] === 'string') {
        const ms = Date.parse(times[ver]);
        if (Number.isFinite(ms) && ms >= 0) {
          ts = Math.floor(ms / 1000);
        }
      }
      result.set(ver, {
        publishTimestamp: ts,
        dshEngine: meta.engines && typeof meta.engines.dsh === 'string' ? meta.engines.dsh : undefined,
      });
    }
    return result;
  } catch {
    return new Map();
  } finally {
    clearTimeout(timer);
  }
}

function collectCandidateVersions(currentPkg, npmVersions) {
  const byVersion = new Map();

  // 1. 扫描 Git 标签（vX.Y.Z 且 major >= 2）
  const tagLines = runGit(['tag', '-l', 'v*'])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (const tag of tagLines) {
    const version = tag.slice(1);
    const parsed = parseSemver(version);
    if (!parsed || parsed.major < 2) continue;

    const tagPkg = readGitPackageJson(tag);
    if (!tagPkg || tagPkg.private === true || !tagPkg.dsh || !tagPkg.dsh.bundle) continue;

    const { commit, publishTimestamp } = resolveCommitAndTimestamp(tag);
    const npmMeta = npmVersions.get(version);
    const engine = (npmMeta && npmMeta.dshEngine)
      || (tagPkg.engines && typeof tagPkg.engines.dsh === 'string' ? tagPkg.engines.dsh : DEFAULT_DSH_ENGINE);

    byVersion.set(version, {
      version,
      publishTimestamp: (npmMeta && npmMeta.publishTimestamp !== null) ? npmMeta.publishTimestamp : publishTimestamp,
      source: npmMeta
        ? { type: 'npm' }
        : { type: 'git', url: REPO_HTTPS_URL, commit },
      engines: { dsh: engine },
    });
  }

  // 2. 若当前 HEAD 版本尚未打 tag，也纳入候选列表
  const headVersion = typeof currentPkg.version === 'string' ? currentPkg.version.trim() : '';
  const headParsed = parseSemver(headVersion);
  if (
    headParsed
    && headParsed.major >= 2
    && currentPkg.private !== true
    && currentPkg.dsh
    && currentPkg.dsh.bundle
    && !byVersion.has(headVersion)
  ) {
    const { commit, publishTimestamp } = resolveCommitAndTimestamp('HEAD');
    const npmMeta = npmVersions.get(headVersion);
    const engine = (npmMeta && npmMeta.dshEngine)
      || (currentPkg.engines && typeof currentPkg.engines.dsh === 'string' ? currentPkg.engines.dsh : DEFAULT_DSH_ENGINE);

    byVersion.set(headVersion, {
      version: headVersion,
      publishTimestamp: (npmMeta && npmMeta.publishTimestamp !== null) ? npmMeta.publishTimestamp : publishTimestamp,
      source: npmMeta
        ? { type: 'npm' }
        : { type: 'git', url: REPO_HTTPS_URL, commit },
      engines: { dsh: engine },
    });
  }

  // 3. 若 npm 上还有未对应本地 tag 的合法版本，一并补录
  for (const [version, npmMeta] of npmVersions.entries()) {
    if (byVersion.has(version)) continue;
    if (npmMeta.publishTimestamp === null) continue;
    byVersion.set(version, {
      version,
      publishTimestamp: npmMeta.publishTimestamp,
      source: { type: 'npm' },
      engines: { dsh: npmMeta.dshEngine || DEFAULT_DSH_ENGINE },
    });
  }

  return Array.from(byVersion.values()).sort((a, b) => compareSemverDesc(a.version, b.version));
}

function renderLandingHtml(indexDoc, latestVersion) {
  const plugin = indexDoc.plugins[0];
  const escapedVersion = latestVersion || 'latest';
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${plugin.title.zh} · DSH 插件市场索引</title>
  <style>
    :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
    body { max-width: 760px; margin: 48px auto; padding: 0 20px; line-height: 1.65; }
    header { display: flex; align-items: center; gap: 16px; margin-bottom: 24px; }
    header img { width: 52px; height: 52px; border-radius: 12px; border: 1px solid rgba(128,128,128,.25); padding: 6px; background: #fff; }
    h1 { margin: 0; font-size: 1.55rem; }
    .sub { margin: 4px 0 0; opacity: .75; font-size: .95rem; }
    .card { border: 1px solid rgba(128,128,128,.25); border-radius: 12px; padding: 18px 20px; margin: 16px 0; }
    code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .9rem; }
    pre { overflow-x: auto; padding: 12px 14px; border-radius: 8px; background: rgba(128,128,128,.12); margin: 10px 0 0; }
    a { color: #2563eb; text-decoration: none; }
    a:hover { text-decoration: underline; }
    .meta { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 20px; font-size: .9rem; opacity: .85; }
  </style>
</head>
<body>
  <header>
    <img src="icons/dsh-plugin-scu-urp.svg" alt="${plugin.name}">
    <div>
      <h1>${plugin.title.zh}</h1>
      <p class="sub">${plugin.name} · v${escapedVersion} · DSH Format-1 插件市场索引</p>
    </div>
  </header>

  <p>${plugin.description.zh}</p>

  <div class="card">
    <strong>方式一：在 DeepSeek Harness「发现」页订阅索引源</strong>
    <ol>
      <li>打开 DeepSeek Harness → <strong>插件</strong> → 在<strong>实验性插件</strong>下开启<strong>自定义插件索引</strong>。</li>
      <li>切换至<strong>发现</strong>标签页 → 点击<strong>添加索引源</strong>，粘贴下方地址：</li>
    </ol>
    <pre><code>${INDEX_PUBLIC_URL}</code></pre>
  </div>

  <div class="card">
    <strong>方式二：命令行安装</strong>
    <pre><code># npm 公开源（发布后可用）
dsh plugin --profile web add ${plugin.name}

# GitHub 仓库直装
dsh plugin --profile web add github:AR-26710-1/dsh-plugin-scu-urp</code></pre>
  </div>

  <div class="meta">
    <a href="index.json">查看 index.json</a>
    <a href="${REPO_HTTPS_URL}">GitHub 仓库</a>
    <a href="${REPO_HTTPS_URL}/releases">版本发布与桌面端下载</a>
  </div>
</body>
</html>
`;
}

function locateValidatorModule() {
  const candidates = [];
  if (process.env.DSH_MARKET_INDEX_VALIDATOR) {
    candidates.push(process.env.DSH_MARKET_INDEX_VALIDATOR);
  }
  if (process.env.APPDATA) {
    candidates.push(path.join(
      process.env.APPDATA,
      'npm',
      'node_modules',
      '@deepseek-ai',
      'dsh',
      'node_modules',
      '@deepseek-ai',
      'dsh-plugin-market-index',
      'lib',
      'index.js',
    ));
  }
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function validateWithOfficialParser(indexDoc) {
  const validatorPath = locateValidatorModule();
  if (!validatorPath) {
    console.log('[market-index] 未检测到本机 @deepseek-ai/dsh-plugin-market-index，跳过官方校验。');
    return;
  }

  const validatorUrl = pathToFileURL(validatorPath).href;
  const mod = await import(validatorUrl);
  if (typeof mod.parseMarketIndex !== 'function' || typeof mod.marketInstallTarget !== 'function') {
    throw new Error(`校验模块缺少导出函数：${validatorPath}`);
  }

  const parsed = mod.parseMarketIndex(indexDoc, INDEX_PUBLIC_URL);
  console.log(`[market-index] 官方校验通过 (${validatorPath})`);
  for (const plugin of parsed.plugins) {
    console.log(`[market-index] 插件 ${plugin.name} 共 ${plugin.versions.length} 个版本：`);
    for (const ver of plugin.versions) {
      const target = mod.marketInstallTarget(plugin.name, ver);
      console.log(`  - v${ver.version} (ts=${ver.publishTimestamp}, dsh=${ver.engines.dsh || '*'}) -> ${target.spec}`);
    }
  }
}

async function main() {
  const { output, stars, skipNpmCheck } = parseArgs(process.argv.slice(2));
  const outDir = path.dirname(output);
  const iconsDir = path.join(outDir, 'icons');

  const pkg = readJson(path.join(REPO_ROOT, 'package.json'));
  const enLocale = readJson(path.join(REPO_ROOT, 'locale', 'en.json'));
  const zhLocale = readJson(path.join(REPO_ROOT, 'locale', 'zh.json'));
  const iconSrc = path.join(REPO_ROOT, 'icon.svg');

  if (!existsSync(iconSrc)) {
    throw new Error(`缺少插件图标文件：${iconSrc}`);
  }

  const npmVersions = skipNpmCheck ? new Map() : await fetchNpmPublishedVersions(pkg.name);
  if (!skipNpmCheck) {
    console.log(`[market-index] npm 源检测完成：找到 ${npmVersions.size} 个已发布 DSH bundle 版本。`);
  }

  const versions = collectCandidateVersions(pkg, npmVersions);
  if (versions.length === 0) {
    throw new Error('未能收集到任何符合 DSH Format-1 规范的插件版本。');
  }

  const authorName = typeof pkg.author === 'string'
    ? pkg.author
    : (pkg.author && typeof pkg.author.name === 'string' ? pkg.author.name : 'AR-26710-1');

  const indexDoc = {
    format: 1,
    title: {
      en: 'SCU URP Assistant DSH Index',
      zh: '川大教务助手 DSH 插件索引',
    },
    description: {
      en: 'Official DSH plugin market index for Sichuan University URP & Microservices Assistant.',
      zh: '四川大学教务与微服务助手（SCU URP Assistant）官方 DSH 插件市场索引源。',
    },
    metadata: {
      categories: {
        education: {
          title: {
            en: 'Education & Campus',
            zh: '教务与校园',
          },
        },
      },
      labels: {
        scu: {
          title: {
            en: 'SCU',
            zh: '四川大学',
          },
        },
        'ai-crafted': {
          title: {
            en: 'AI Co-Created',
            zh: 'AI 协同构建',
          },
        },
      },
      sortKeys: {
        github_stars: {
          title: {
            en: 'GitHub Stars',
            zh: 'GitHub Stars',
          },
          order: 'desc',
        },
      },
    },
    plugins: [
      {
        name: pkg.name,
        title: {
          en: enLocale.meta.title,
          zh: zhLocale.meta.title,
        },
        description: {
          en: enLocale.meta.description,
          zh: zhLocale.meta.description,
        },
        icon: 'icons/dsh-plugin-scu-urp.svg',
        author: authorName,
        homepage: HOMEPAGE_URL,
        repository: {
          url: REPO_HTTPS_URL,
        },
        metadata: {
          category: 'education',
          keywords: Array.isArray(pkg.keywords) ? pkg.keywords : [],
          labels: ['scu', 'ai-crafted'],
          sortKeys: stars !== null ? { github_stars: stars } : {},
        },
        versions,
      },
    ],
  };

  mkdirSync(iconsDir, { recursive: true });
  copyFileSync(iconSrc, path.join(iconsDir, 'dsh-plugin-scu-urp.svg'));
  writeFileSync(output, `${JSON.stringify(indexDoc, null, 2)}\n`, 'utf8');
  writeFileSync(path.join(outDir, 'index.html'), renderLandingHtml(indexDoc, versions[0].version), 'utf8');
  writeFileSync(path.join(outDir, '.nojekyll'), '', 'utf8');

  console.log(`[market-index] 已生成：${output}`);
  await validateWithOfficialParser(indexDoc);
}

main().catch((err) => {
  console.error('[market-index] 生成或校验失败：', err);
  process.exit(1);
});
