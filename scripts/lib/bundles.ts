import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"

/**
 * Tauri writes bundles under the workspace target directory (`target/`), but
 * older layouts put them under `app/src-tauri/target/`. Check both.
 */
export function bundleDirs(root: string, target: string | undefined, kind: string): string[] {
  const dirs = [
    join(root, "target", ...(target ? [target] : []), "release", "bundle", kind),
    join(root, "app", "src-tauri", "target", ...(target ? [target] : []), "release", "bundle", kind),
  ]
  return dirs.filter((dir) => existsSync(dir))
}

/** List files in the matching bundle directories, sorted by name. */
export function bundleFiles(root: string, target: string | undefined, kind: string, extensions: string[]): string[] {
  return bundleDirs(root, target, kind)
    .flatMap((dir) =>
      readdirSync(dir)
        .filter((name) => extensions.some((ext) => name.toLowerCase().endsWith(ext.toLowerCase())))
        .map((name) => join(dir, name)),
    )
    .sort()
}
