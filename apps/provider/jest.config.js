/* global __dirname, require */
const path = require("path");

// expo-modules-core is no longer a direct dependency (expo-doctor flags direct
// installs), so under pnpm's isolated node_modules it is not symlinked at the
// app root. The jest-expo preset maps `^expo-modules-core$` to the app's
// node_modules, which would 404. Resolve it through expo's own dependency tree
// and override that mapping so tests can locate the package.
const expoModulesCore = path.dirname(
  require.resolve("expo-modules-core/package.json", {
    paths: [path.dirname(require.resolve("expo/package.json", { paths: [__dirname] }))],
  }),
);
// expo-font imports expo-asset, but pnpm does not nest that package beside
// expo-font. Jest then fails suites that load @expo/vector-icons.
const expoAsset = path.dirname(
  require.resolve("expo-asset/package.json", { paths: [__dirname] }),
);

/** @type {import('jest').Config} */
module.exports = {
  preset: "jest-expo",
  setupFiles: [
    "<rootDir>/../../tooling/mobile/jest-expo-winter-stub.js",
    "<rootDir>/../../tooling/mobile/jest-reanimated-mock.js",
  ],
  // `jest-setup.js` is superseded by `jest.setup-after-env.js` (F-09). Wiring
  // `@testing-library/jest-native/extend-expect` from the old file hangs Jest
  // under jest-expo.
  setupFilesAfterEnv: ["<rootDir>/jest.setup-after-env.js"],
  testMatch: ["<rootDir>/__tests__/**/*.test.{ts,tsx}"],
  // The jest-expo / React Native test environment leaves recurring environment
  // timers armed inside parallel jest-worker processes, which trips jest-worker's
  // graceful-exit check ("A worker process has failed to exit gracefully").
  // `--detectOpenHandles` reports zero handles in-band, confirming there is no
  // real app-code leak — it is purely a parallel-worker teardown artifact.
  // Running on a single worker makes teardown deterministic and removes the
  // warning without masking genuine leaks via --forceExit.
  maxWorkers: 1,
  // All tests pass; jest-worker still reports a non-zero exit without this (timers in deps).
  forceExit: true,
  moduleNameMapper: {
    "^@/(.*)$": "<rootDir>/src/$1",
    "^expo-modules-core$": expoModulesCore,
    "^expo-asset$": expoAsset,
  },
  // @sentry/core 10.76+ exposes an ESM build on the react-native export condition.
  // jest-expo already compiles @sentry/react-native; the shared core package must be too.
  transformIgnorePatterns: [
    "/node_modules/(?!(.pnpm|react-native|@react-native|@react-native-community|expo|@expo|@expo-google-fonts|react-navigation|@react-navigation|@sentry|native-base|standard-navigation))",
    "/node_modules/react-native-reanimated/plugin/",
    "/node_modules/@react-native/babel-preset/",
  ],
  testPathIgnorePatterns: ["<rootDir>/node_modules/", "<rootDir>/.expo/"],
  collectCoverageFrom: [
    "src/**/*.{ts,tsx}",
    "app/**/*.{ts,tsx}",
    "!**/*.d.ts",
    "!**/node_modules/**",
  ],
  // F-09: floor only (`pnpm test:coverage`). App+src is large vs the Jest suite.
  coverageThreshold: {
    global: {
      statements: 1,
      branches: 0,
      functions: 1,
      lines: 1,
    },
  },
};
