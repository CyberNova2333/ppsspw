// SPDX-License-Identifier: AGPL-3.0-only
// This file is part of PPSSPW and is licensed under GNU AGPLv3 with Additional Terms (see LICENSE and LICENSE-ADDITIONAL_TERMS-zh-CN.md; ref: LICENSE-ADDITIONAL_TERMS-en.md).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, mkdir, copyFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OUTPUT, verifyStaticOutput } from './prepare-deploy.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const domain = 'ppsspw.cbnv.me';
const sha = /^[a-f0-9]{64}$/;
const git = (...args) => execFileSync('git', ['-C', ROOT, ...args], { encoding: 'utf8' }).trim();
function require(ok, message) { if (!ok) throw new Error(message); }

export async function writeDocsRedirects(out) {
  const routes = [
    ['docs', 'zh-CN', 'https://docs.cbnv.me/ppsspw/docs/', '文档已迁移', '打开 PPSSPW 中文文档'],
    ['en/docs', 'en', 'https://docs.cbnv.me/ppsspw/en/docs/', 'Documentation has moved', 'Open PPSSPW documentation'],
  ];
  for (const [path, lang, target, title, label] of routes) {
    const html = `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<script src="/anti-claude.js" data-anti-claude="1"></script>
<title>${title} | PPSSPW</title>
<link rel="canonical" href="${target}">
<noscript><meta http-equiv="refresh" content="0;url=${target}"></noscript>
</head>
<body>
<h1>${title}</h1>
<p><a id="docs-link" href="${target}">${label}</a></p>
<script>
const target = new URL(${JSON.stringify(target)});
target.search = location.search;
target.hash = location.hash;
document.getElementById('docs-link').href = target.href;
location.replace(target.href);
</script>
</body>
</html>
`;
    await mkdir(join(out, path), { recursive: true });
    await writeFile(join(out, path, 'index.html'), html, { flag: 'wx' });
  }
}

export async function exportPages(destination) {
  const out = resolve(destination);
  require(out !== resolve(OUTPUT) && !out.startsWith(resolve(OUTPUT) + sep), '输出目录不能位于原始构建目录内');
  await verifyStaticOutput(OUTPUT);
  require(!git('status', '--porcelain', '--', 'deps/ppsspp-wasm', 'wasm-page/src', 'wasm-page/public', 'wasm-page/package.json', 'wasm-page/pnpm-lock.yaml', 'scripts/ci', 'scripts/package-player.py', 'Makefile'), '只允许从干净的已提交构建源码发布');
  const commit = git('rev-parse', 'HEAD');
  require(/^[a-f0-9]{40}$/.test(commit), '缺少源码提交');
  const build = JSON.parse(await readFile(join(OUTPUT, 'build-info.json'), 'utf8'));
  require(sha.test(build.resources?.sourceFingerprint || ''), '缺少已验证核心源码指纹，不能发布旧预编译包');
  const actual = execFileSync('python3', [join(ROOT, 'scripts/fingerprint-wasm-source.py')], { encoding: 'utf8' }).trim();
  require(actual === build.resources.sourceFingerprint, '核心源码指纹不一致');
  require(build.diagnostics?.irBlockProfile === false && build.diagnostics?.frameTiming === false, '禁止发布诊断构建');
  const digest = createHash('sha256');
  for (const name of ['PPSSPPSDL.js','PPSSPPSDL.wasm','PPSSPPSDL.data','PPSSPPSDL.worker.js']) {
    const p = join(OUTPUT, 'build-wasm', name);
    if (name.endsWith('.worker.js') && !(await lstat(p).catch(e => e.code === 'ENOENT' ? null : Promise.reject(e)))) continue;
    digest.update(name).update(await readFile(p));
  }
  require(digest.digest('hex') === build.revision, '核心文件与打包版本不一致');
  let total=0, files=0;
  await mkdir(out); // do not overwrite an existing directory
  try {
    async function copy(dir) {
      for (const item of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir,item.name), rel=relative(OUTPUT,path);
        if (rel === 'edgeone.json') continue;
        require(!item.isSymbolicLink(), '拒绝符号链接');
        require(!/(^|[/\\])(?:resources|node_modules|\.git|\.env[^/\\]*|game-catalog\.json|game-manifests)([/\\]|$)/i.test(rel), '拒绝本地输入和预置游戏');
        require(!/\.(?:map|iso|cso|chd|pbp|elf|prx|zip|7z|rar|pem|key)$/i.test(rel), '拒绝非发布资产');
        const dest=join(out,rel);
        if (item.isDirectory()) { await mkdir(dest); await copy(path); }
        else {
          require(item.isFile(), '拒绝特殊文件');
          const size=(await lstat(path)).size;
          total+=size; files++;
          require(size<=100*1024*1024 && total<=700*1024*1024 && files<=10000, '发布产物超出预算');
          await copyFile(path,dest);
        }
      }
    }
    await copy(OUTPUT);
    await writeDocsRedirects(out);
    // Only the subset of the original policy supported by HTML meta is applied here.
    // X-Frame-Options / frame-ancestors and server response headers require a capable host.
    const index=join(out,'index.html');
    const html=await readFile(index,'utf8');
    require(/<head(?:\s[^>]*)?>/i.test(html), '缺少 HTML head');
    const policy=`<meta http-equiv="Content-Security-Policy" content="connect-src 'self' blob: https:; worker-src 'self' blob:; form-action 'none'; frame-src 'none'; script-src-attr 'none'; object-src 'none'; base-uri 'self'"><meta name="referrer" content="no-referrer">`;
    await writeFile(index, html.replace(/<head(?:\s[^>]*)?>/i, m=>m+policy));
    await copyFile(join(ROOT, 'ASSETS_LICENSES.md'),join(out,'ASSETS_LICENSES.txt'));
    await writeFile(join(out,'CNAME'),domain+'\n');
    await writeFile(join(out,'.nojekyll'),'');
    await writeFile(join(out,'robots.txt'),'User-agent: ClaudeBot\nDisallow: /\n\nUser-agent: Claude-SearchBot\nDisallow: /\n\nUser-agent: Claude-User\nDisallow: /\n\nUser-agent: Claude-Web\nDisallow: /\n\nUser-agent: anthropic-ai\nDisallow: /\n\nUser-agent: *\nAllow: /\n');
    await writeFile(join(out,'demo-info.json'),JSON.stringify({schema:1,mode:'native',sourceCommit:commit,sourceFingerprint:actual,revision:build.revision,deploymentRevision:build.deploymentRevision,correspondingSource:'https://github.com/CyberNova2333/ppsspw/tree/'+commit},null,2)+'\n');
    // Index and build-info are part of the versioned offline shell.
    execFileSync('python3', ['-c', 'import runpy,sys;from pathlib import Path;runpy.run_path(sys.argv[1])["package_offline_shell"](Path(sys.argv[2]))',join(ROOT,'scripts/package-player.py'),out], {stdio:'inherit'});
    console.log('GitHub Pages static output verified:',files,'files,',total,'bytes');
  } catch(error) { await rm(out,{recursive:true,force:true}); throw error; }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length!==4||process.argv[2]!=='--out') throw new Error('usage: node scripts/ci/prepare-pages.mjs --out <new-directory>');
  await exportPages(process.argv[3]);
}
