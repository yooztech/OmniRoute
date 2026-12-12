#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { prepare } from "./prepare.mjs";
import { buildArgs, imageTags } from "./image.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const usage =
  "Usage: node downstream/release.mjs --output ABSENT_ABSOLUTE_DIR [--config PATH] [--push]";
const childEnv = { ...process.env };
delete childEnv.GHCR_TOKEN;
for (const key of ["INITIAL_PASSWORD", "DATA_DIR", "NODE_TEST_CONTEXT"]) delete childEnv[key];
// Node's child_process copies this variable from process.env unless the env
// object has its own property; undefined omits it from the spawned process.
childEnv.NODE_V8_COVERAGE = undefined;

async function testPlan(configPath, patches) {
  const manifestPath = path.resolve(path.dirname(configPath), "patches", "tests.json");
  let manifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" && patches.length === 0) return [];
    throw error;
  }
  const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  if (
    !object(manifest) ||
    manifest.version !== 1 ||
    !object(manifest.patches) ||
    Object.keys(manifest).some((k) => !["version", "patches"].includes(k))
  )
    throw new Error("Invalid patch tests manifest");
  const entries = Object.keys(manifest.patches);
  if (
    entries.some((name) => !patches.includes(name)) ||
    patches.some((name) => !entries.includes(name))
  )
    throw new Error("Patch tests manifest does not match applied patches");
  const names = new Set();
  const plan = [];
  for (const patch of patches) {
    const mapping = manifest.patches[patch];
    if (
      !object(mapping) ||
      Object.keys(mapping).some((k) => !["regression", "related"].includes(k))
    )
      throw new Error(`Invalid tests for ${patch}`);
    for (const kind of ["regression", "related"]) {
      if (!Array.isArray(mapping[kind]) || mapping[kind].length === 0)
        throw new Error(`Missing ${kind} tests for ${patch}`);
      for (const test of mapping[kind]) {
        if (
          !object(test) ||
          Object.keys(test).some((k) => !["name", "argv", "env"].includes(k)) ||
          typeof test.name !== "string" ||
          !test.name.trim() ||
          names.has(test.name) ||
          !Array.isArray(test.argv) ||
          !test.argv.length ||
          test.argv.some((arg) => typeof arg !== "string" || !arg) ||
          (test.env !== undefined &&
            (!object(test.env) ||
              Object.entries(test.env).some(
                ([key, value]) =>
                  !key || key.includes("=") || key === "GHCR_TOKEN" || typeof value !== "string"
              )))
        )
          throw new Error(`Invalid or duplicate test in ${patch}`);
        names.add(test.name);
        plan.push({
          patch,
          kind,
          name: test.name,
          argv: test.argv,
          ...(test.env === undefined ? {} : { env: test.env }),
          status: "pending",
        });
      }
    }
  }
  return plan;
}

export function parseArgs(args) {
  const options = { config: path.join(here, "config.json"), push: false };
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--help" || flag === "-h") return { help: true };
    if (seen.has(flag)) throw new Error(`Duplicate option: ${flag}`);
    seen.add(flag);
    if (flag === "--push") options.push = true;
    else if (flag === "--output" || flag === "--config") {
      const value = args[++i];
      if (!value || value.startsWith("-")) throw new Error(`Missing value for ${flag}`);
      options[flag.slice(2)] = value;
    } else throw new Error(`Unknown option: ${flag}`);
  }
  if (!options.output || !path.isAbsolute(options.output))
    throw new Error("--output must be an absolute path to an absent directory");
  return options;
}

let interruption;
let activeChild;
let groupTermination;
function interrupt(signal) {
  interruption ??= signal;
  if (!activeChild || groupTermination) return;
  const child = activeChild;
  const send = (childSignal) => {
    try {
      if (process.platform === "win32") child.kill(childSignal);
      else if (child.pid) process.kill(-child.pid, childSignal);
    } catch (error) {
      if (error.code !== "ESRCH") console.error(`Could not signal child: ${error.message}`);
    }
  };
  send(signal);
  // A command can exit before its descendants; retain escalation independently
  // of its close event so that an ignoring descendant cannot outlive the release.
  groupTermination = new Promise((resolve) =>
    setTimeout(() => {
      send("SIGKILL");
      resolve();
    }, 500)
  );
}
function checkInterrupted() {
  if (interruption) throw new Error(`Interrupted by ${interruption}`);
}
async function command(
  program,
  args,
  { cwd = root, capture = false, input, env = childEnv, cleanup = false } = {}
) {
  if (!cleanup) checkInterrupted();
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd,
      env,
      detached: process.platform !== "win32",
      stdio: [input === undefined ? "inherit" : "pipe", capture ? "pipe" : "inherit", "inherit"],
    });
    activeChild = child;
    let stdout = "";
    let spawnError;
    if (capture)
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        stdout += chunk;
      });
    if (input !== undefined) {
      child.stdin.on("error", (error) => {
        if (error.code !== "EPIPE") console.error(error.message);
      });
      child.stdin.end(input);
    }
    child.on("error", (error) => {
      spawnError = error;
    });
    child.on("close", async (status, signal) => {
      if (groupTermination) await groupTermination;
      if (activeChild === child) activeChild = undefined;
      groupTermination = undefined;
      if (spawnError) return reject(spawnError);
      if (interruption && !cleanup) reject(new Error(`Interrupted by ${interruption}`));
      else if (status !== 0)
        reject(new Error(`${program} ${args[0]} failed (exit ${status ?? signal})`));
      else resolve(capture ? stdout.trim() : undefined);
    });
  });
}

export async function release(options) {
  const config = JSON.parse(await readFile(options.config, "utf8"));
  const toolCommit = await command("git", ["rev-parse", "HEAD"], {
    capture: true,
  });
  const tags = imageTags(config, toolCommit);
  const token = process.env.GHCR_TOKEN;
  const username = process.env.GHCR_USERNAME || config.image.split("/")[1];
  if (options.push && (!token || !username))
    throw new Error("--push requires GHCR_TOKEN and a GHCR username");

  // Public tag names are never written to the local daemon in push mode.
  const localTag = options.push
    ? `omniroute-release-local:${randomBytes(16).toString("hex")}`
    : null;
  let daemonHost;
  if (localTag) {
    try {
      await command("skopeo", ["--version"], { capture: true });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      throw new Error("Local --push requires Skopeo on PATH (install the skopeo package)");
    }
    daemonHost =
      (!childEnv.DOCKER_CONTEXT && childEnv.DOCKER_HOST) ||
      (await command("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], {
        capture: true,
      }));
    if (!daemonHost.startsWith("unix://")) {
      throw new Error("Local --push requires a Docker context with a Unix socket");
    }
  }

  // Exclusive creation protects existing files and directories, including symlinks.
  await mkdir(options.output);
  const source = path.join(options.output, "source");
  const metadataPath = path.join(options.output, "image.json");
  console.log("Testing downstream tooling");
  const tests = (await readdir(here))
    .filter((name) => name.endsWith(".test.mjs"))
    .sort()
    .map((name) => path.join(here, name));
  await command(process.execPath, ["--test", ...tests]);
  console.log("Preparing pinned candidate and patches");
  let candidate;
  delete process.env.GHCR_TOKEN;
  try {
    candidate = await prepare({ output: source, config: options.config });
  } finally {
    if (token !== undefined) process.env.GHCR_TOKEN = token;
  }
  checkInterrupted();
  const metadata = {
    ...candidate,
    toolCommit,
    tags,
    imageId: null,
    platform: "linux/amd64",
    scope: "official-baseline+patches",
    tests: [],
    manifest: "pending",
    install: "not-required",
    health: "pending",
    smoke: "pending",
    pushed: false,
    pushedTags: [],
    localTag,
    localImageCleanup: "not-attempted",
  };
  const save = () => writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`);
  await save();
  try {
    metadata.tests = await testPlan(options.config, candidate.patches);
    metadata.manifest = "passed";
  } catch (error) {
    metadata.manifest = "failed";
    await save();
    throw error;
  }
  await save();
  if (candidate.patches.length) {
    const testEnv = {
      ...childEnv,
      CI: "true",
      JWT_SECRET: randomBytes(32).toString("hex"),
      API_KEY_SECRET: randomBytes(32).toString("hex"),
    };
    metadata.install = "running";
    await save();
    try {
      await command("npm", ["ci"], { cwd: source, env: testEnv });
      metadata.install = "passed";
    } catch (error) {
      metadata.install = "failed";
      await save();
      throw error;
    }
    await save();
    for (const test of metadata.tests) {
      test.status = "running";
      await save();
      try {
        await command(test.argv[0], test.argv.slice(1), {
          cwd: source,
          env: { ...testEnv, ...test.env },
        });
        test.status = "passed";
      } catch (error) {
        test.status = "failed";
        await save();
        throw error;
      }
      await save();
    }
  }
  console.log("Building and loading linux/amd64 image");
  await command(
    "docker",
    buildArgs(
      { output: source, platform: "linux/amd64", push: false, localTag },
      config,
      toolCommit,
      candidate.patches,
      candidate.candidateCommit
    )
  );
  const imageId = await command(
    "docker",
    ["image", "inspect", "--format", "{{.Id}}", localTag ?? tags[2]],
    {
      capture: true,
    }
  );
  if (!imageId) throw new Error("Docker returned an empty image ID");
  metadata.imageId = imageId;
  await save();
  let container;
  try {
    console.log("Checking container health");
    container = await command(
      "docker",
      ["run", "-d", "--health-interval=5s", "--health-start-period=30s", imageId],
      { capture: true }
    );
    if (!container) throw new Error("Docker returned an empty container ID");
    const deadline = Date.now() + 300_000;
    for (;;) {
      const health = await command(
        "docker",
        [
          "inspect",
          "--format",
          "{{if .State.Health}}{{.State.Health.Status}}{{else}}missing{{end}}",
          container,
        ],
        { capture: true }
      );
      if (health === "healthy") break;
      if (health !== "starting") throw new Error(`Container health is ${health || "missing"}`);
      if (Date.now() >= deadline)
        throw new Error("Container did not become healthy within 300 seconds");
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(5000, Math.max(0, deadline - Date.now())))
      );
    }
    metadata.health = "passed";
    await save();
    // The image's HEALTHCHECK probes HTTP status; also verify the route body.
    await command("docker", [
      "exec",
      container,
      "node",
      "-e",
      "fetch('http://127.0.0.1:20128/healthz', { signal: AbortSignal.timeout(10000) }).then(async r => { if (r.status !== 200 || await r.text() !== 'ok\\n') process.exit(1); }).catch(() => process.exit(1))",
    ]);
    metadata.smoke = "passed";
    await save();
    if (localTag) {
      // Separate auth and temporary files from other invocations and from Docker's login state.
      const authFile = path.join(options.output, "registry-auth.json");
      const env = { ...childEnv, TMPDIR: options.output };
      try {
        console.log("Logging in to GHCR");
        await command(
          "skopeo",
          ["login", "--authfile", authFile, "--username", username, "--password-stdin", "ghcr.io"],
          { input: `${token}\n`, env }
        );
        for (const tag of tags) {
          console.log(`Pushing ${tag}`);
          await command(
            "skopeo",
            [
              "copy",
              "--src-daemon-host",
              daemonHost,
              "--dest-authfile",
              authFile,
              `docker-daemon:${imageId}`,
              `docker://${tag}`,
            ],
            { env }
          );
          metadata.pushedTags.push(tag);
          metadata.pushed = metadata.pushedTags.length === tags.length;
          await save();
        }
      } finally {
        try {
          await rm(authFile, { force: true });
        } catch (error) {
          console.warn(
            `Could not remove release registry credentials at ${authFile}: ${error.message}`
          );
        }
      }
    }
  } catch (error) {
    if (metadata.health === "pending") metadata.health = "failed";
    else if (metadata.smoke === "pending") metadata.smoke = "failed";
    await save();
    throw error;
  } finally {
    if (container) {
      try {
        await command("docker", ["logs", container], { cleanup: true });
      } catch (error) {
        console.error(error.message);
      }
      try {
        await command("docker", ["rm", "-f", container], { cleanup: true });
      } catch (error) {
        if (!metadata.pushed) throw error;
        console.warn(
          `Published, but could not remove smoke container ${container}: ${error.message}`
        );
      }
    }
  }
  if (metadata.pushed) {
    try {
      const owner = await command("docker", ["image", "inspect", "--format", "{{.Id}}", localTag], {
        capture: true,
        cleanup: true,
      });
      if (owner !== imageId)
        throw new Error("the local tag no longer points to the published image");
      await command("docker", ["image", "rm", "--no-prune", localTag], {
        cleanup: true,
      });
      metadata.localImageCleanup = "removed";
    } catch (error) {
      metadata.localImageCleanup = "failed";
      console.warn(`Published, but could not clean local image ${localTag}: ${error.message}`);
    }
    await save();
  } else {
    checkInterrupted();
  }
  console.log(`${options.push ? "Published" : "Validated"}: ${tags.join(", ")}`);
  console.log(`Metadata: ${metadataPath}`);
  return metadata;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.on("SIGINT", () => interrupt("SIGINT"));
  process.on("SIGTERM", () => interrupt("SIGTERM"));
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) console.log(usage);
    else await release(options);
  } catch (error) {
    console.error(error.message);
    process.exitCode =
      interruption === "SIGINT" ? 130 : interruption === "SIGTERM" ? 143 : (error.exitCode ?? 1);
  }
}
