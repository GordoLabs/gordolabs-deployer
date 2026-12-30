// Loads the WorkOS package only when WorkOS is the way to sign in. The bundle has it inside; from source, a package
// that is missing is named instead of failing somewhere else.

export class OptionalModuleMissingError extends Error {
  readonly code = "optional_module_missing" as const;
  readonly packageName: string;
  readonly feature: string;

  constructor(packageName: string, feature: string, options?: { cause?: unknown }) {
    super(
      `${feature} needs the optional package ${packageName}, which is not installed. ` +
        "Run pnpm install.",
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "OptionalModuleMissingError";
    this.packageName = packageName;
    this.feature = feature;
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * True iff `err` is Node's "module not found" error naming exactly `packageName`
 * as the missing package (ESM: `Cannot find package 'x'`; CJS: `Cannot find
 * module 'x'`, or a subpath of it). A missing transitive dependency of an
 * installed package names a different package, so it is NOT a match.
 */
export function isMissingPackage(err: unknown, packageName: string): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  const name = escapeRegExp(packageName);
  if (code === "ERR_MODULE_NOT_FOUND") {
    return new RegExp(`Cannot find package '${name}'`).test(err.message);
  }
  if (code === "MODULE_NOT_FOUND") {
    return new RegExp(`Cannot find module '${name}(/[^']*)?'`).test(err.message);
  }
  return false;
}

/**
 * Runs `load()`; maps a missing `packageName` to `OptionalModuleMissingError`
 * and rethrows anything else unchanged. `load` must contain a string-literal
 * `import()` (of the package, or of a workspace module that imports it).
 */
export async function importOptional<T>(packageName: string, feature: string, load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (err) {
    if (isMissingPackage(err, packageName)) throw new OptionalModuleMissingError(packageName, feature, { cause: err });
    throw err;
  }
}
