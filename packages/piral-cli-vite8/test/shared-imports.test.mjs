import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

import { create } from '../lib/vite8/pilet.js';

Object.assign(process.env, {
  BUILD_PCKG_NAME: 'shared-import-test',
  BUILD_PCKG_VERSION: '1.0.0',
  BUILD_TIME_FULL: '0',
  PIRAL_CLI_VERSION: '1.12.2',
  NODE_ENV: 'production',
});

async function buildFixture(t, { version, minify }, source) {
  const root = await mkdtemp(join(tmpdir(), 'piral-vite8-shared-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entryModule = join(root, 'index.js');
  const localEntry = join(root, 'shared.js');
  await writeFile(entryModule, source);
  await writeFile(localEntry, 'export const marker = "local";');
  await writeFile(join(root, 'lazy.js'), 'export const load = () => import("jspdf");');
  const bundler = await create({
    root,
    entryModule,
    outDir: join(root, 'dist'),
    outFile: 'index.js',
    version,
    develop: false,
    watch: false,
    sourceMaps: true,
    minify,
    externals: ['react'],
    importmap: [
      {
        name: 'jspdf',
        id: 'jspdf@4.2.1',
        requireId: 'jspdf@*',
        ref: 'jspdf.js',
        entry: localEntry,
        type: 'local',
      },
      {
        name: '@example/remote',
        id: '@example/remote@abcdef0',
        requireId: '@example/remote@abcdef0',
        ref: 'https://example.com/remote.js',
        entry: 'https://example.com/remote.js',
        type: 'remote',
      },
    ],
  });
  await bundler.bundle();
  const files = await readdir(join(root, 'dist'));
  const chunks = new Map(
    await Promise.all(
      files
        .filter((file) => file.endsWith('.js'))
        .map(async (file) => [file, await readFile(join(root, 'dist', file), 'utf8')]),
    ),
  );
  return { root, chunks };
}

function instantiate(code, modules, requests) {
  const exports = {};
  runInNewContext(code, {
    System: {
      register(dependencies, declare) {
        const registration = declare(
          (name, value) => {
            if (typeof name === 'string') {
              exports[name] = value;
            } else {
              Object.assign(exports, name);
            }
          },
          {
            import: async (id) => {
              requests.push(id);
              assert.ok(modules.has(id), `Unresolved dynamic dependency: ${id}`);
              return modules.get(id);
            },
          },
        );
        dependencies.forEach((id, index) => {
          assert.ok(modules.has(id), `Unresolved static dependency: ${id}`);
          registration.setters[index](modules.get(id));
        });
        registration.execute();
      },
    },
  });
  return exports;
}

for (const version of ['v2', 'v3']) {
  for (const minify of [false, true]) {
    test(`maps shared imports in ${version}, minify=${minify}`, async (t) => {
      const { chunks } = await buildFixture(
        t,
        { version, minify },
        `
        import { marker } from "jspdf";
        import { globalMarker } from "react";
        export { remoteMarker } from "@example/remote";
        export const staticMarker = marker;
        export { globalMarker };
        export const label = ["jspdf", "@example/remote"];
        export const load = () => import("jspdf");
        export const loadRemote = () => import("@example/remote");
        export const loadGlobal = () => import("react");
        export const loadComputed = (id) => import(/* @vite-ignore */ id);
        export const loadSplit = () => import("./lazy.js");
      `,
      );
      const local = { marker: 'local' };
      const remote = { remoteMarker: 'remote' };
      const global = { globalMarker: 'global' };
      const modules = new Map([
        ['jspdf@*', local],
        ['@example/remote@abcdef0', remote],
        ['react', global],
      ]);
      const requests = [];
      for (const [file, code] of chunks) {
        if (file !== 'index.js' && file !== 'jspdf.js') {
          modules.set(`./${file}`, instantiate(code, modules, requests));
        }
      }
      const entry = instantiate(chunks.get('index.js'), modules, requests);
      assert.equal(entry.staticMarker, 'local');
      assert.equal(entry.remoteMarker, 'remote');
      assert.equal(entry.globalMarker, 'global');
      assert.deepEqual(Array.from(entry.label), ['jspdf', '@example/remote']);
      assert.deepEqual(requests, []);
      assert.equal(await entry.load(), local);
      assert.equal(await entry.loadRemote(), remote);
      assert.equal(await entry.loadGlobal(), global);
      assert.equal(await entry.loadComputed('jspdf@*'), local);
      const split = await entry.loadSplit();
      assert.equal(await split.load(), local);
      assert.deepEqual(requests.slice(0, 4), ['jspdf@*', '@example/remote@abcdef0', 'react', 'jspdf@*']);
      assert.equal(requests.at(-1), 'jspdf@*');
      assert.ok(chunks.has('jspdf.js'), 'Local shared dependency must still be emitted');
    });

    test(`keeps dynamic-only sharing lazy in ${version}, minify=${minify}`, async (t) => {
      const { root, chunks } = await buildFixture(
        t,
        { version, minify },
        `
        export const load = () => import('jspdf');
      `,
      );
      const shared = { marker: 'local' };
      const requests = [];
      const entry = instantiate(chunks.get('index.js'), new Map([['jspdf@*', shared]]), requests);
      assert.deepEqual(requests, []);
      assert.equal(await entry.load(), shared);
      assert.deepEqual(requests, ['jspdf@*']);
      const banner = chunks.get('index.js').split('\n')[0];
      assert.ok(banner.includes('"jspdf@4.2.1":"jspdf.js"'));
      const map = JSON.parse(await readFile(join(root, 'dist', 'index.js.map'), 'utf8'));
      assert.ok(map.sources.some((source) => source.endsWith('index.js')));
    });
  }
}
