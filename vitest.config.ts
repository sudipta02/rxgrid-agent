import { configDefaults, defineConfig } from "vitest/config";

// web/ is a separate npm package with its own vitest (run `npm test` inside web/).
export default defineConfig({
  test: { exclude: [...configDefaults.exclude, "web/**", "**/cdk.out/**"] },
});
