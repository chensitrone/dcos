import { defineConfig } from "vitest/config"

type SharedRealProfile = {
  include: string[]
  testTimeout?: number
  hookTimeout?: number
}

type AliasRealProfile = SharedRealProfile & {
  rootAlias: string
}

export function defineTsconfigPathsRealProfile({
  include,
  testTimeout,
}: SharedRealProfile) {
  return defineConfig({
    resolve: { tsconfigPaths: true },
    test: {
      environment: "node",
      include,
      ...(testTimeout === undefined ? {} : { testTimeout }),
    },
  })
}

export function defineAliasRealProfile({
  include,
  testTimeout,
  hookTimeout,
  rootAlias,
}: AliasRealProfile) {
  return defineConfig({
    test: {
      include,
      ...(testTimeout === undefined ? {} : { testTimeout }),
      ...(hookTimeout === undefined ? {} : { hookTimeout }),
    },
    resolve: {
      alias: { "@": rootAlias },
    },
  })
}
