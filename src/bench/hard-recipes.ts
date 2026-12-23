import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface HardRecipe {
  dockerfile: string[];
  testCommand: string;
  testGlobs: string[];
}

const KNOWN_FAILURES_PLUGIN = join(import.meta.dirname, "known_failures.py");

// The suite runs once while the image builds, at the path the factory mounts, so that later runs find a warm compile cache.
const warmCache = (command: string) =>
  `RUN mkdir -p /cache && cp -a /app /work && cd /work && { ${command} >/dev/null 2>&1 || true; } && chmod -R a+rwX /cache && rm -rf /work`;

// Old suites hold tests that fail here before any change. They are recorded as the user the factory runs containers as, without network, because both decide what fails.
function pytestRecipe(paths: string, environment: string, testGlobs: string[], options = "", lists = ["known-failures"]): HardRecipe {
  const testCommand = `python -m pytest -q -p no:cacheprovider -p known_failures ${options} ${paths}`;
  const record = (list: string) => `RECORD_FAILURES=/cache/${list} HOME=/tmp ${user} ${testCommand} >/dev/null 2>&1 || true;`;
  const user = `setpriv --reuid=${process.getuid?.()} --regid=${process.getgid?.()} --clear-groups`;
  return {
    dockerfile: [
      `ENV PYTHONDONTWRITEBYTECODE=1 ${environment}:/cache`,
      `COPY <<'PLUGIN' /cache/known_failures.py\n${readFileSync(KNOWN_FAILURES_PLUGIN, "utf8")}PLUGIN`,
      `RUN --network=none touch /cache/known-failures && cp -a /app /work && chown -R ${process.getuid?.()} /work /cache && cd /work && { ${lists.map(record).join(" ")} } && rm -rf /work`,
    ],
    testCommand,
    testGlobs,
  };
}

function goRecipe(testCommand: string, testGlobs: string[]): HardRecipe {
  return { dockerfile: ["ENV GOCACHE=/cache/go", warmCache(testCommand)], testCommand, testGlobs };
}

const JEST = "node /node_modules/jest/bin/jest.js --silent --maxWorkers=2 --cacheDirectory /cache/jest";
const CHANGED_FILES = "{ git diff --name-only main; git ls-files --others --exclude-standard; }";
// The full suite takes longer than the factory allows a test run, so a run tests the changed test files and the ones named after changed sources.
const CHANGED_TESTS =
  `$(${CHANGED_FILES} | sed -nE 's#^src/(.*)\\.tsx?$#test/\\1-test#p; s#^test/.*-test\\.[jt]sx?$#&#p' | sort -u)`;
// The ini test replaces os.stat with a stub that breaks pytest itself on this Python. The network device tests sleep between retries, past the time a run has, so they run only when changed.
const ANSIBLE_TESTS =
  `$({ find test/units -name 'test_*.py' -not -name test_find_ini_config_file.py -not -path '*/modules/network/*'; ${CHANGED_FILES} | grep -E '^test/units/modules/network/(.*/)?test_[^/]*\\.py$'; } | sort -u | grep -vxFf /cache/known-failures)`;

const RECIPES: Record<string, HardRecipe> = {
  "ansible__ansible": pytestRecipe(
    ANSIBLE_TESTS,
    "PYTHONPATH=/work/lib:/work/test/lib",
    ["test/**"],
    "",
    ["isolated", "known-failures"],
  ),
  // The directories left out open a real browser and hang; the suite's own conftest overrides --ignore.
  "qutebrowser__qutebrowser": pytestRecipe(
    "$(ls -d tests/unit/*/ tests/unit/test_*.py | grep -vE '/(browser|javascript|__pycache__)/')",
    "QT_QPA_PLATFORM=offscreen PYTEST_QT_API=pyqt5 QUTE_QT_WRAPPER=PyQt5 PYTHONPATH=/work",
    ["tests/**"],
    "--override-ini=addopts= --disable-warnings --benchmark-disable",
  ),
  "internetarchive__openlibrary": pytestRecipe("openlibrary", "PYTHONPATH=/work:/app:/app/vendor/infogami", ["**/test_*.py", "**/tests/**"]),
  // The tag reader's own tests disagree with the image's TagLib version.
  "navidrome__navidrome": goRecipe("go test $(go list ./... | grep -v /metadata/taglib)", ["**/*_test.go", "tests/**"]),
  "future-architect__vuls": goRecipe("go test ./...", ["**/*_test.go"]),
  // The Redis tests start a container of their own.
  "flipt-io__flipt": goRecipe("go test $(go list ./... | grep -v /cache/redis)", ["**/*_test.go", "**/testdata/**"]),
  "element-hq__element-web": {
    dockerfile: ["RUN ln -s /app/node_modules /node_modules", warmCache(`${JEST} test/components/views`)],
    testCommand: `files="${CHANGED_TESTS}"; [ -z "$files" ] || ${JEST} --passWithNoTests $files`,
    testGlobs: ["test/**"],
  },
};

export function recipeFor(id: string): HardRecipe {
  const entry = Object.entries(RECIPES).find(([repository]) => id.startsWith(`instance_${repository}-`));
  if (!entry) throw new Error(`no recipe for ${id}: add its repository to src/bench/hard-recipes.ts`);
  return entry[1];
}
