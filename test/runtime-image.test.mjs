import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// 生产镜像只复制 Dockerfile 里列出的文件；服务端引用的本地文件必须都在其中，否则上线会启动失败。
test('服务端引用的本地文件都会被复制进生产镜像', () => {
  const dockerfile = readFileSync(join(root, 'deploy/Dockerfile'), 'utf8');
  const copied = [...dockerfile.matchAll(/^COPY --from=build \/src\/(\S+)/gm)].map(m => m[1].replace(/\/$/, ''));
  const seen = new Set();
  const queue = readdirSync(join(root, 'server')).filter(f => f.endsWith('.mjs')).map(f => `server/${f}`);
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    const src = readFileSync(join(root, file), 'utf8');
    for (const [, spec] of src.matchAll(/from\s+'(\.{1,2}\/[^']+)'/g)) {
      queue.push(relative(root, normalize(join(root, dirname(file), spec))).replaceAll('\\', '/'));
    }
  }
  for (const file of seen) {
    assert.ok(copied.some(c => file === c || file.startsWith(`${c}/`)), `${file} 没有被复制进生产镜像`);
  }
});
