import { cpSync, rmSync, writeFileSync } from 'node:fs'
import { expect, onTestFinished, test } from 'vitest'
import { runVitest, useTmpFS } from '#test-utils'

// a workspace whose app imports a package from outside the app's root, so
// the cached app modules hold `/@fs/<workspace>/lib/...` urls
const structure = {
  'pnpm-workspace.yaml': 'packages:\n  - app\n  - lib\n',
  // each checkout has its own lockfile, which names the folder of the cache
  'node_modules/.pnpm/lock.yaml': "lockfileVersion: '9.0'\n",
  'lib/where.js': `export const where = import.meta.filename`,
  'app/src/value.ts': `export const value = 1`,
  'app/basic.test.ts': /* ts */ `
    import { fileURLToPath, pathToFileURL } from 'node:url'
    import { expect, test } from 'vitest'
    import { where } from '../lib/where.js'
    import { value } from './src/value'
    test('runs the modules of this checkout', () => {
      // the file that the runner was asked to run, not what the module says about itself
      const testFile = pathToFileURL(expect.getState().testPath)
      expect(value).toBe(1)
      expect(import.meta.url).toBe(testFile.href)
      expect(where).toBe(fileURLToPath(new URL('../lib/where.js', testFile)))
    })
  `,
}

function cacheRow(stdout: string) {
  return stdout
    .split('\n')
    .find((line) => line.trimStart().startsWith('Cache '))
    ?.trim()
}

test('a cache filled in one checkout is read from a copy of it in another directory', async () => {
  const first = useTmpFS(structure, false)
  const cacheDir = `${first.root}-cache`
  const copy = `${first.root}-copy`
  onTestFinished(() => {
    rmSync(cacheDir, { recursive: true, force: true })
    rmSync(copy, { recursive: true, force: true })
  })

  const cold = await runVitest({
    root: `${first.root}/app`,
    fsModuleCache: true,
    fsModuleCachePath: cacheDir,
  })
  expect(cold.stderr).toBe('')
  expect(cold.testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "runs the modules of this checkout": "passed",
      },
    }
  `)
  expect(cacheRow(cold.stdout)).toMatch(/^Cache {2}3 transformed/)
  await cold.ctx?.close()

  // the original stays in place, so a cached module that still pointed into
  // it would run the original's `lib/where.js` and fail the assertion
  cpSync(first.root, copy, { recursive: true })

  const relocated = await runVitest({
    root: `${copy}/app`,
    fsModuleCache: true,
    fsModuleCachePath: cacheDir,
  })
  expect(relocated.stderr).toBe('')
  expect(relocated.testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.ts": {
        "runs the modules of this checkout": "passed",
      },
    }
  `)
  expect(cacheRow(relocated.stdout)).toMatchInlineSnapshot(`"Cache  3 from disk"`)
})

test('code that looks like the placeholder or a path inside the workspace root runs unchanged', async () => {
  const first = useTmpFS(
    {
      'pnpm-workspace.yaml': 'packages:\n  - app\n  - lib\n',
      'lib/plain.js': `export const plain = 1`,
      'app/basic.test.js': /* js */ `
        import { readFileSync } from 'node:fs'
        import { expect, test } from 'vitest'
        import * as plain from '../lib/plain.js'
        import * as placeholder from '../lib/placeholder.js'
        test('keeps the strings of the code', () => {
          // read at runtime, so that no transform or cache touches it
          const expected = JSON.parse(readFileSync(new URL('../expected.txt', import.meta.url), 'utf-8'))
          expect({ ...placeholder, ...plain }).toEqual(expected)
        })
      `,
    },
    false,
  )
  // split, so that this file does not contain the placeholder either
  const placeholder = ['@@vitest-cache', 'root@@'].join('-')
  // a path that ends with the workspace root, but is outside of it
  const lookalike = `/opt${first.root}/x.js`
  writeFileSync(
    `${first.root}/lib/placeholder.js`,
    `export const placeholder = ${JSON.stringify(placeholder)}`,
  )
  // a plugin adds the path, so it is in the cached code but not in the source.
  // the config is part of the cache key, so it holds the path in two pieces
  // that do not contain the workspace root; a copy computes the same key
  const [start, end] = [lookalike.slice(0, 9), lookalike.slice(9)]
  writeFileSync(
    `${first.root}/app/vitest.config.js`,
    /* js */ `export default {
      plugins: [{
        name: 'add-path',
        transform(code, id) {
          if (id.endsWith('/lib/plain.js')) {
            const added = ${JSON.stringify(start)} + ${JSON.stringify(end)}
            return code + '\\nexport const added = ' + JSON.stringify(added)
          }
        },
      }],
    }`,
  )
  writeFileSync(
    `${first.root}/expected.txt`,
    JSON.stringify({ placeholder, plain: 1, added: lookalike }),
  )

  const cacheDir = `${first.root}-cache`
  const copy = `${first.root}-copy`
  onTestFinished(() => {
    rmSync(cacheDir, { recursive: true, force: true })
    rmSync(copy, { recursive: true, force: true })
  })

  const passed = {
    'basic.test.js': { 'keeps the strings of the code': 'passed' },
  }

  // without the fs module cache, the forks pool still hands modules to workers as files
  const uncached = await runVitest({
    root: `${first.root}/app`,
    pool: 'forks',
    fsModuleCache: false,
  })
  expect(uncached.stderr).toBe('')
  expect(uncached.testTree()).toEqual(passed)
  await uncached.ctx?.close()

  const cold = await runVitest({
    root: `${first.root}/app`,
    pool: 'forks',
    fsModuleCache: true,
    fsModuleCachePath: cacheDir,
  })
  expect(cold.stderr).toBe('')
  expect(cold.testTree()).toEqual(passed)
  await cold.ctx?.close()

  cpSync(first.root, copy, { recursive: true })
  const relocated = await runVitest({
    root: `${copy}/app`,
    pool: 'forks',
    fsModuleCache: true,
    fsModuleCachePath: cacheDir,
  })
  expect(relocated.stderr).toBe('')
  expect(relocated.testTree()).toEqual(passed)
  // `lib/plain.js` still names the first checkout's root inside the added path
  expect(cacheRow(relocated.stdout)).toMatchInlineSnapshot(`"Cache  1 from disk, 1 transformed"`)
})

test('a module whose transform adds the placeholder is read again by the same checkout', async () => {
  const { root } = useTmpFS(
    {
      'pnpm-workspace.yaml': 'packages:\n  - app\n  - lib\n',
      'lib/marked.js': `export const value = 1`,
      'app/basic.test.js': /* js */ `
        import { expect, test } from 'vitest'
        import { marker, value } from '../lib/marked.js'
        test('keeps the placeholder that the transform added', () => {
          expect(value).toBe(1)
          expect(marker).toBe(['@@vitest-cache', 'root@@'].join('-'))
        })
      `,
      // split, so that no file contains the placeholder
      'app/vitest.config.js': /* js */ `export default {
        plugins: [{
          name: 'add-placeholder',
          transform(code, id) {
            if (id.endsWith('/lib/marked.js')) {
              return code + '\\nexport const marker = ' + JSON.stringify(['@@vitest-cache', 'root@@'].join('-'))
            }
          },
        }],
      }`,
    },
    false,
  )
  const cacheDir = `${root}-cache`
  onTestFinished(() => rmSync(cacheDir, { recursive: true, force: true }))

  const passed = {
    'basic.test.js': { 'keeps the placeholder that the transform added': 'passed' },
  }
  const options = { root: `${root}/app`, fsModuleCache: true, fsModuleCachePath: cacheDir }

  const cold = await runVitest(options)
  expect(cold.stderr).toBe('')
  expect(cold.testTree()).toEqual(passed)
  expect(cacheRow(cold.stdout)).toMatch(/^Cache {2}2 transformed/)
  await cold.ctx?.close()

  const warm = await runVitest(options)
  expect(warm.stderr).toBe('')
  expect(warm.testTree()).toEqual(passed)
  expect(cacheRow(warm.stdout)).toBe('Cache  2 from disk')
})
