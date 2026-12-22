export interface HardRecipe {
  dockerfile: string[];
  testCommand: string;
  testGlobs: string[];
}

const GO_TEST = "go test ./...";
const JEST = "node /node_modules/jest/bin/jest.js --silent --cacheDirectory /cache/jest test/components/views/settings";

// The suite runs once while the image builds, at the path the factory mounts, so that later runs find a warm compile cache.
const warmCache = (command: string) =>
  `RUN mkdir -p /cache && cp -a /app /work && cd /work && { ${command} >/dev/null 2>&1 || true; } && chmod -R a+rwX /cache && rm -rf /work`;

const RECIPES: Record<string, HardRecipe> = {
  "internetarchive__openlibrary": {
    dockerfile: ["ENV PYTHONPATH=/work:/app:/app/vendor/infogami PYTHONDONTWRITEBYTECODE=1"],
    testCommand: "pytest openlibrary -q -p no:cacheprovider",
    testGlobs: ["**/test_*.py", "**/tests/**"],
  },
  "navidrome__navidrome": {
    dockerfile: ["ENV GOCACHE=/cache/go", warmCache(GO_TEST)],
    testCommand: GO_TEST,
    testGlobs: ["**/*_test.go", "tests/**"],
  },
  "element-hq__element-web": {
    dockerfile: ["RUN ln -s /app/node_modules /node_modules", warmCache(JEST)],
    testCommand: JEST,
    testGlobs: ["test/**"],
  },
};

export function recipeFor(id: string): HardRecipe {
  const entry = Object.entries(RECIPES).find(([repository]) => id.startsWith(`instance_${repository}-`));
  if (!entry) throw new Error(`no recipe for ${id}: add its repository to src/bench/hard-recipes.ts`);
  return entry[1];
}
