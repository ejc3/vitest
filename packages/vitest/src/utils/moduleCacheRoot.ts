import { splitSourceMap } from './moduleSourceMap'

// The fs module cache writes this placeholder in place of the workspace root,
// so a cache filled in one checkout can be read from another one.
export const CACHE_ROOT_PLACEHOLDER = '@@vitest-cache-root@@'

/**
 * Puts the workspace root back where the cache wrote the placeholder.
 */
export function expandCacheRoot(content: string, root: string | undefined): string {
  if (!root || !content.includes(CACHE_ROOT_PLACEHOLDER)) {
    return content
  }
  // a function replacer, so that a `$` in the path is not read as a pattern
  return content.replaceAll(CACHE_ROOT_PLACEHOLDER, () => root)
}

/**
 * Reads the content of a file that a cached fetch result points to.
 */
export function parseCachedModuleFile(
  content: string,
  pathBase: string | undefined,
): { code: string; sourceMap: string | undefined } {
  return splitSourceMap(expandCacheRoot(content, pathBase))
}
