import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { parseArgs } from "./release.mjs";

const cli = fileURLToPath(new URL("./release.mjs", import.meta.url));
const nested = process.env.OMNIROUTE_RELEASE_TEST_CHILD === "1";

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

async function fixture(t, failCoverage = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), "omniroute-release-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo"),
    patches = path.join(root, "patches"),
    bin = path.join(root, "bin");
  await Promise.all([mkdir(repo), mkdir(patches), mkdir(bin)]);
  await writeFile(path.join(bin, "package.json"), '{"type":"commonjs"}');
  git(repo, "-c", "init.templateDir=", "init", "--quiet");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "config", "commit.gpgSign", "false");
  git(repo, "config", "core.hooksPath", "/dev/null");
  const pkg = {
    name: "release-fixture",
    version: "1.0.0",
    scripts: { postinstall: "node setup.cjs", test: "exit 99" },
  };
  await writeFile(path.join(repo, "package.json"), JSON.stringify(pkg));
  await writeFile(
    path.join(repo, "package-lock.json"),
    JSON.stringify({
      name: pkg.name,
      version: pkg.version,
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": { name: pkg.name, version: pkg.version, hasInstallScript: true },
      },
    })
  );
  await writeFile(
    path.join(repo, "setup.cjs"),
    "if(process.env.GHCR_TOKEN || process.env.INITIAL_PASSWORD || process.env.DATA_DIR || process.env.NODE_V8_COVERAGE) process.exit(10);\n"
  );
  await writeFile(
    path.join(repo, "check.cjs"),
    `const test=require('node:test'); const assert=require('node:assert/strict'); test('patched behavior and isolated environment',()=>{ assert.equal(process.env.GHCR_TOKEN,undefined); assert.equal(process.env.INITIAL_PASSWORD,undefined); assert.equal(process.env.DATA_DIR,undefined); assert.equal(process.env.NODE_V8_COVERAGE,undefined); assert.equal(process.env.CI,'true'); assert.ok(process.env.JWT_SECRET); assert.ok(process.env.API_KEY_SECRET); assert.equal(require('./app.cjs')(2),42); assert.equal(${failCoverage},false); });\n`
  );
  await writeFile(
    path.join(repo, "related.cjs"),
    "const test=require('node:test'); const assert=require('node:assert/strict'); test('explicit prerequisites',()=>{ assert.equal(process.env.INITIAL_PASSWORD,'fixture-password'); assert.equal(process.env.DATA_DIR,'fixture-data'); assert.equal(process.env.GHCR_TOKEN,undefined); assert.equal(require('./app.cjs')(2),42); });\n"
  );
  await writeFile(path.join(repo, "app.cjs"), "module.exports = value => value + 1;\n");
  await writeFile(path.join(repo, "Dockerfile"), "FROM scratch AS runner-base\n");
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");
  await writeFile(path.join(repo, "app.cjs"), "module.exports = value => value + 40;\n");
  git(repo, "add", "app.cjs");
  git(repo, "commit", "--quiet", "-m", "patch behavior");
  const patch = git(repo, "format-patch", "-1", "--stdout");
  await writeFile(path.join(patches, "change.patch"), `${patch}\n`);
  await writeFile(path.join(patches, "series"), "change.patch\n");
  const manifest = {
    version: 1,
    patches: {
      "change.patch": {
        regression: [{ name: "regression", argv: ["node", "--test", "check.cjs"] }],
        related: [
          {
            name: "related",
            argv: ["node", "--test", "related.cjs"],
            env: {
              INITIAL_PASSWORD: "fixture-password",
              DATA_DIR: "fixture-data",
            },
          },
        ],
      },
    },
  };
  await writeFile(path.join(patches, "tests.json"), JSON.stringify(manifest));
  const config = path.join(root, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      upstreamRepository: repo,
      upstreamCommit: base,
      upstreamTag: "v1.2.3",
      image: "ghcr.io/example/app",
      revision: 1,
      patchesDir: "patches",
    })
  );
  const state = path.join(root, "docker-state");
  await mkdir(state);
  const docker = path.join(bin, "docker");
  const skopeo = path.join(bin, "skopeo");
  const unrelatedTags = {
    "ghcr.io/example/app:1.2.3-fork.1": "sha256:historical",
    "omniroute-release-local:another-batch": "sha256:concurrent",
    "other/repository:keep": "sha256:unrelated",
  };
  await writeFile(path.join(state, "tags.json"), JSON.stringify(unrelatedTags));
  await writeFile(
    docker,
    `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const a = process.argv.slice(2), dir = process.env.DOCKER_STATE;
const file = name => path.join(dir, name);
const tags = () => JSON.parse(fs.readFileSync(file('tags.json')));
const saveTags = images => fs.writeFileSync(file('tags.json'), JSON.stringify(images));
if (process.env.GHCR_TOKEN) process.exit(10);
if (a[0] === 'buildx' && process.env.WAIT_BUILD === 'ignore') {
  require('child_process').spawn(process.execPath, ['-e', \`const fs=require('fs'); process.on('SIGINT',()=>{}); process.on('SIGTERM',()=>{}); fs.writeFileSync(process.env.DOCKER_STATE+'/ready','yes'); setTimeout(()=>fs.writeFileSync(process.env.DOCKER_STATE+'/leaked','yes'),2000); setInterval(()=>{},1000);\`], { stdio: 'inherit' });
  process.on('SIGINT', () => process.exit(0)); process.on('SIGTERM', () => process.exit(0));
  setInterval(() => {}, 1000);
  return;
}
if (a[0] === 'buildx' && process.env.WAIT_BUILD === '1') {
  const child = require('child_process').spawn(process.execPath, ['-e', \`const fs=require('fs'); process.on('SIGINT',stop); process.on('SIGTERM',stop); function stop(){setTimeout(()=>{fs.writeFileSync(process.env.DOCKER_STATE+'/grandchild-stopped','yes'); process.exit(0)},150)}; fs.writeFileSync(process.env.DOCKER_STATE+'/ready','yes'); setInterval(()=>{},1000);\`], { stdio: 'inherit' });
  process.on('SIGINT', () => {}); process.on('SIGTERM', () => {});
  child.on('exit', () => process.exit(0));
  return;
}
if (a[0] === 'context' && a[1] === 'inspect') console.log('unix:///fixture.sock');
if (a[0] === 'buildx') {
  const images = tags();
  for (let i = 0; i < a.length; i++) if (a[i] === '--tag') {
    const tag = a[i+1];
    if (tag.startsWith('omniroute-release-local:') && !a.includes('io.omniroute.downstream.local-release=' + tag)) process.exit(7);
    images[tag] = 'sha256:fixture';
  }
  saveTags(images);
  fs.writeFileSync(file('image'), 'loaded');
}
if (a[0] === 'image' && a[1] === 'inspect') {
  const id = tags()[a.at(-1)];
  if (!id) process.exit(2);
  console.log(id);
}
if (a[0] === 'image' && a[1] === 'rm') {
  const localTag = a.at(-1);
  const images = tags();
  const registry = JSON.parse(fs.readFileSync(file('registry.json')));
  if (a.length !== 4 || a[2] !== '--no-prune' || registry.length !== 3 ||
      images[localTag] !== 'sha256:fixture' || fs.existsSync(file('container')) ||
      process.env.FAIL_CLEANUP === '1') process.exit(8);
  delete images[localTag];
  saveTags(images);
  fs.rmSync(file('image'));
}
if (a[0] === 'run') { if (!fs.existsSync(file('image'))) process.exit(2); fs.writeFileSync(file('container'), a.at(-1)); console.log('fixture-container'); }
if (a[0] === 'inspect') { if (!fs.existsSync(file('container'))) process.exit(2); const health = process.env.FIXTURE_HEALTH || 'healthy'; if (health === 'healthy') fs.writeFileSync(file('healthy-image'), fs.readFileSync(file('container'))); console.log(health); }
if (a[0] === 'exec') { if (!fs.existsSync(file('container')) || process.env.FAIL_SMOKE === '1') process.exit(2); fs.writeFileSync(file('smoked-image'), fs.readFileSync(file('container'))); }
if (['login', 'push', 'tag', 'prune', 'rmi', 'volume', 'system'].includes(a[0])) process.exit(11);
if (a[0] === 'rm') fs.rmSync(file('container'));
`
  );
  await writeFile(
    skopeo,
    `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const a = process.argv.slice(2), dir = process.env.DOCKER_STATE;
const file = name => path.join(dir, name);
const flag = name => a[a.indexOf(name)+1];
if (process.env.GHCR_TOKEN) process.exit(10);
if (a[0] === '--version') { console.log('skopeo version fixture'); process.exit(0); }
if (a[0] === 'login') {
  if (fs.readFileSync(0, 'utf8').trim() !== 'test-token') process.exit(2);
  fs.writeFileSync(flag('--authfile'), 'authenticated');
  fs.writeFileSync(file('login'), 'authenticated');
} else if (a[0] === 'copy') {
  const images = JSON.parse(fs.readFileSync(file('tags.json')));
  const id = fs.readFileSync(file('smoked-image'), 'utf8');
  if (flag('--src-daemon-host') !== 'unix:///fixture.sock' ||
      fs.readFileSync(flag('--dest-authfile'), 'utf8') !== 'authenticated' ||
      a.at(-2) !== 'docker-daemon:' + id || !Object.values(images).includes(id)) process.exit(2);
  const published = fs.existsSync(file('registry.json')) ? JSON.parse(fs.readFileSync(file('registry.json'))) : [];
  if (process.env.FAIL_PUSH === String(published.length)) process.exit(9);
  published.push(a.at(-1).slice('docker://'.length));
  fs.writeFileSync(file('registry.json'), JSON.stringify(published));
  if (published.length === 3 && process.env.REPLACE_LOCAL === '1') {
    for (const ref in images) if (images[ref] === id) images[ref] = 'sha256:replacement';
    fs.writeFileSync(file('tags.json'), JSON.stringify(images));
  }
} else process.exit(2);
`
  );
  await Promise.all([chmod(docker, 0o755), chmod(skopeo, 0o755)]);
  const output = path.join(root, "output");
  const run = (args = [], env = {}) =>
    spawnSync(process.execPath, [cli, "--config", config, "--output", output, ...args], {
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        OMNIROUTE_RELEASE_TEST_CHILD: "1",
        DOCKER_STATE: state,
        DOCKER_CONTEXT: "",
        DOCKER_HOST: "",
        ...env,
      },
    });
  return {
    root,
    output,
    run,
    state,
    patches,
    manifest,
    config,
    bin,
    unrelatedTags,
  };
}

async function contents(file) {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

test("argument validation requires an absolute output and rejects bad options", () => {
  for (const args of [
    [],
    ["--output", "relative"],
    ["--output"],
    ["--unknown"],
    ["--output", "/a", "--push", "--push"],
    ["--output", "/a", "--config"],
  ])
    assert.throws(() => parseArgs(args));
  assert.equal(parseArgs(["--output", "/a"]).push, false);
});

test("existing output and missing credentials are never modified", { skip: nested }, async (t) => {
  const f = await fixture(t);
  await mkdir(f.output);
  await writeFile(path.join(f.output, "keep"), "original");
  const existing = f.run();
  assert.notEqual(existing.status, 0);
  assert.equal(await readFile(path.join(f.output, "keep"), "utf8"), "original");
  const missing = f.run(["--push"], { GHCR_TOKEN: "" });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /GHCR_TOKEN/);
  assert.equal(await contents(path.join(f.state, "registry.json")), "");
});
test("empty series skips candidate installation and tests", { skip: nested }, async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.patches, "series"), "");
  await rm(path.join(f.patches, "tests.json"));
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const metadata = JSON.parse(await readFile(path.join(f.output, "image.json"), "utf8"));
  assert.equal(metadata.install, "not-required");
  assert.deepEqual(metadata.tests, []);
  assert.equal(metadata.scope, "official-baseline+patches");
  assert.equal(metadata.health, "passed");
  assert.equal(metadata.smoke, "passed");
  assert.equal(metadata.pushed, false);
  assert.equal(
    await contents(path.join(f.output, "source", "node_modules", ".package-lock.json")),
    ""
  );
});
test(
  "missing mapping file and stale empty-series mapping block release",
  { skip: nested },
  async (t) => {
    await t.test("missing", async (t) => {
      const f = await fixture(t);
      await rm(path.join(f.patches, "tests.json"));
      assert.notEqual(f.run().status, 0);
      assert.equal(await contents(path.join(f.state, "image")), "");
    });
    await t.test("stale", async (t) => {
      const f = await fixture(t);
      await writeFile(path.join(f.patches, "series"), "");
      assert.notEqual(f.run().status, 0);
      assert.equal(await contents(path.join(f.state, "image")), "");
    });
  }
);

for (const invalid of [
  { version: 1, patches: {} },
  {
    version: 1,
    patches: {
      "change.patch": {
        regression: [{ name: "r", argv: ["node"] }],
        related: [],
      },
    },
  },
  {
    version: 1,
    patches: {
      "change.patch": {
        regression: [{ name: "r", argv: ["node"] }],
        related: [{ name: "r", argv: ["node"] }],
      },
    },
  },
  {
    version: 1,
    patches: {
      "change.patch": {
        regression: [{ name: "r", argv: [] }],
        related: [{ name: "s", argv: ["node"] }],
      },
    },
  },
  {
    version: 1,
    patches: {
      "change.patch": {
        regression: [{ name: "r", argv: ["node"], env: { GHCR_TOKEN: "secret" } }],
        related: [{ name: "s", argv: ["node"] }],
      },
    },
  },
  { version: 1, patches: { "old.patch": {} } },
]) {
  test("invalid patch manifest blocks installation and build", { skip: nested }, async (t) => {
    const f = await fixture(t);
    await writeFile(path.join(f.patches, "tests.json"), JSON.stringify(invalid));
    const result = f.run(["--push"], { GHCR_TOKEN: "test-token" });
    assert.notEqual(result.status, 0);
    assert.equal(await contents(path.join(f.state, "image")), "");
    assert.equal(await contents(path.join(f.state, "registry.json")), "");
    assert.equal(
      await contents(path.join(f.output, "source", "node_modules", ".package-lock.json")),
      ""
    );
    const metadata = JSON.parse(await readFile(path.join(f.output, "image.json"), "utf8"));
    assert.equal(metadata.pushed, false);
  });
}

test(
  "inherited authentication and data settings do not leak into candidate tests",
  { skip: nested },
  async (t) => {
    const f = await fixture(t);
    const result = f.run([], {
      INITIAL_PASSWORD: "wrong",
      DATA_DIR: "/wrong",
      NODE_V8_COVERAGE: path.join(f.root, "coverage"),
    });
    assert.equal(result.status, 0, result.stderr);
    const metadata = JSON.parse(await readFile(path.join(f.output, "image.json"), "utf8"));
    assert.deepEqual(
      metadata.tests.map((item) => item.status),
      ["passed", "passed"]
    );
  }
);

test("failed HTTP smoke blocks publishing", { skip: nested }, async (t) => {
  const f = await fixture(t);
  const result = f.run(["--push"], {
    GHCR_TOKEN: "test-token",
    FAIL_SMOKE: "1",
  });
  assert.notEqual(result.status, 0);
  assert.equal(await contents(path.join(f.state, "registry.json")), "");
  const metadata = JSON.parse(await readFile(path.join(f.output, "image.json"), "utf8"));
  assert.equal(metadata.health, "passed");
  assert.equal(metadata.smoke, "failed");
  assert.equal(metadata.pushed, false);
});

test(
  "patched candidate failing regression is retained and never built or pushed",
  { skip: nested },
  async (t) => {
    const f = await fixture(t, true);
    const result = f.run(["--push"], { GHCR_TOKEN: "test-token" });
    assert.notEqual(result.status, 0, result.stdout);
    const app = path.join(f.output, "source", "app.cjs");
    const execution = spawnSync(
      process.execPath,
      ["-e", `process.stdout.write(String(require(${JSON.stringify(app)})(2)))`],
      { encoding: "utf8" }
    );
    assert.equal(execution.status, 0, execution.stderr);
    assert.equal(execution.stdout, "42");
    const metadata = JSON.parse(await readFile(path.join(f.output, "image.json"), "utf8"));
    assert.equal(metadata.tests[0].status, "failed");
    assert.equal(metadata.tests[1].status, "pending");
    assert.equal(await contents(path.join(f.state, "image")), "");
    assert.equal(await contents(path.join(f.state, "registry.json")), "");
  }
);

test(
  "unhealthy image cannot log in or push and container is removed",
  { skip: nested },
  async (t) => {
    const f = await fixture(t);
    const result = f.run(["--push"], {
      GHCR_TOKEN: "test-token",
      FIXTURE_HEALTH: "unhealthy",
    });
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /unhealthy/);
    assert.equal(await contents(path.join(f.state, "container")), "");
    assert.equal(await contents(path.join(f.state, "login")), "");
    assert.equal(await contents(path.join(f.state, "registry.json")), "");
    assert.equal(JSON.parse(await readFile(path.join(f.output, "image.json"))).pushed, false);
  }
);

test(
  "failed push retains the run image and records any successfully published tags",
  { skip: nested },
  async (t) => {
    for (const count of [0, 1]) {
      await t.test(`failure after ${count} successful pushes`, async (t) => {
        const f = await fixture(t);
        const result = f.run(["--push"], {
          GHCR_TOKEN: "test-token",
          FAIL_PUSH: String(count),
        });
        assert.notEqual(result.status, 0, result.stdout);
        assert.doesNotMatch(result.stdout, /Published:/);
        assert.doesNotMatch(result.stdout + result.stderr, /test-token/);
        const meta = JSON.parse(await readFile(path.join(f.output, "image.json")));
        assert.equal(meta.pushed, false);
        assert.deepEqual(meta.pushedTags, meta.tags.slice(0, count));
        const registry = await contents(path.join(f.state, "registry.json"));
        assert.deepEqual(registry ? JSON.parse(registry) : [], meta.pushedTags);
        assert.equal(meta.localImageCleanup, "not-attempted");
        assert.deepEqual(JSON.parse(await contents(path.join(f.state, "tags.json"))), {
          ...f.unrelatedTags,
          [meta.localTag]: meta.imageId,
        });
        assert.equal(await contents(path.join(f.state, "container")), "");
        assert.equal(await contents(path.join(f.output, "registry-auth.json")), "");
      });
    }
  }
);

test(
  "healthy local validation leaves image loaded but does not publish",
  { skip: nested },
  async (t) => {
    const f = await fixture(t);
    const result = f.run([], { GHCR_TOKEN: "" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await contents(path.join(f.state, "image")), "loaded");
    assert.equal(await contents(path.join(f.state, "container")), "");
    assert.equal(await contents(path.join(f.state, "login")), "");
    assert.equal(await contents(path.join(f.state, "registry.json")), "");
    assert.equal(JSON.parse(await readFile(path.join(f.output, "image.json"))).pushed, false);
  }
);

test(
  "healthy release publishes every metadata tag and removes only its own local image",
  { skip: nested },
  async (t) => {
    const f = await fixture(t);
    const result = f.run(["--push"], { GHCR_TOKEN: "test-token" });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /test-token/);
    const metadata = JSON.parse(await readFile(path.join(f.output, "image.json")));
    assert.equal(metadata.pushed, true);
    assert.equal(metadata.scope, "official-baseline+patches");
    assert.equal(metadata.manifest, "passed");
    assert.equal(metadata.install, "passed");
    assert.deepEqual(
      metadata.tests.map((entry) => entry.status),
      ["passed", "passed"]
    );
    assert.deepEqual(metadata.patches, ["change.patch"]);
    assert.match(metadata.candidateCommit, /^[0-9a-f]{40}$/);
    assert.equal(metadata.health, "passed");
    assert.equal(metadata.smoke, "passed");
    assert.deepEqual(
      JSON.parse(await contents(path.join(f.state, "registry.json"))),
      metadata.tags
    );
    assert.equal(await contents(path.join(f.state, "healthy-image")), metadata.imageId);
    assert.deepEqual(metadata.pushedTags, metadata.tags);
    assert.match(metadata.localTag, /^omniroute-release-local:[0-9a-f]{32}$/);
    assert.equal(metadata.localImageCleanup, "removed");
    assert.equal(await contents(path.join(f.state, "image")), "");
    assert.deepEqual(JSON.parse(await contents(path.join(f.state, "tags.json"))), f.unrelatedTags);
    assert.equal(await contents(path.join(f.output, "registry-auth.json")), "");
    assert.equal(await contents(path.join(f.state, "container")), "");
  }
);

for (const [scenario, env, retained] of [
  ["Docker refuses removal", { FAIL_CLEANUP: "1" }, "sha256:fixture"],
  ["local tag changed ownership", { REPLACE_LOCAL: "1" }, "sha256:replacement"],
]) {
  test(`publication stays successful when ${scenario}`, { skip: nested }, async (t) => {
    const f = await fixture(t);
    const result = f.run(["--push"], { GHCR_TOKEN: "test-token", ...env });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Published:/);
    assert.match(result.stderr, /Published, but could not clean local image/);
    const meta = JSON.parse(await readFile(path.join(f.output, "image.json")));
    assert.equal(meta.pushed, true);
    assert.deepEqual(meta.pushedTags, meta.tags);
    assert.equal(meta.localImageCleanup, "failed");
    assert.deepEqual(JSON.parse(await contents(path.join(f.state, "tags.json"))), {
      ...f.unrelatedTags,
      [meta.localTag]: retained,
    });
  });
}

for (const [signal, expected] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
]) {
  test(
    `interruption by ${signal} waits for the build process group and retains direct output`,
    { skip: nested, timeout: 120000 },
    async (t) => {
      const f = await fixture(t);
      const child = spawn(process.execPath, [cli, "--config", f.config, "--output", f.output], {
        env: {
          ...process.env,
          PATH: `${f.bin}:${process.env.PATH}`,
          OMNIROUTE_RELEASE_TEST_CHILD: "1",
          DOCKER_STATE: f.state,
          WAIT_BUILD: "1",
        },
        stdio: "ignore",
      });
      const finished = new Promise((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code, childSignal) => resolve({ code, childSignal }));
      });
      t.after(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      });
      const deadline = Date.now() + 90000;
      while (!(await contents(path.join(f.state, "ready")))) {
        if (child.exitCode !== null) assert.fail(`release exited before build: ${child.exitCode}`);
        if (Date.now() > deadline) assert.fail("build did not start");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      child.kill(signal);
      assert.deepEqual(await finished, { code: expected, childSignal: null });
      assert.equal(await contents(path.join(f.state, "grandchild-stopped")), "yes");
      assert.ok(await contents(path.join(f.output, "image.json")));
      assert.ok(await contents(path.join(f.output, "source", "app.cjs")));
    }
  );
}

for (const [signal, expected] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
]) {
  test(
    `${signal} kills a stubborn grandchild after its parent exits`,
    { skip: nested, timeout: 120000 },
    async (t) => {
      const f = await fixture(t);
      const child = spawn(process.execPath, [cli, "--config", f.config, "--output", f.output], {
        env: {
          ...process.env,
          PATH: `${f.bin}:${process.env.PATH}`,
          OMNIROUTE_RELEASE_TEST_CHILD: "1",
          DOCKER_STATE: f.state,
          WAIT_BUILD: "ignore",
        },
        stdio: "ignore",
      });
      const finished = new Promise((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code) => resolve(code));
      });
      t.after(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      });
      const deadline = Date.now() + 90000;
      while (!(await contents(path.join(f.state, "ready")))) {
        if (child.exitCode !== null) assert.fail(`release exited before build: ${child.exitCode}`);
        if (Date.now() > deadline) assert.fail("build did not start");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      child.kill(signal);
      assert.equal(await finished, expected);
      await new Promise((resolve) => setTimeout(resolve, 2200));
      assert.equal(await contents(path.join(f.state, "leaked")), "");
    }
  );
}
