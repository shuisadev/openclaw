import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { callGateway } from "../src/gateway/call.js";
import { createOpenClawTestInstance } from "../test/helpers/openclaw-test-instance.js";
import { resolveRepoRoot } from "./lib/repo-root.mjs";

const repo = resolveRepoRoot(import.meta.url);
const sessionTitle = "Menu proof session";

async function run(bin: string, args: string[], options: { cwd?: string } = {}): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const child = spawn(bin, args, { cwd: options.cwd ?? repo, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) {
        resolve(stdout.trim());
      } else {
        reject(new Error(`${bin} ${args.join(" ")} exited ${code}: ${stderr.slice(-2000)}`));
      }
    });
  });
}

export async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv.filter((arg) => arg !== "--"),
    options: {
      "target-sha": { type: "string" },
      phase: { type: "string" },
      "expected-label": { type: "string" },
      "other-label": { type: "string" },
      serial: { type: "string" },
      "output-dir": { type: "string" },
    },
  });
  const targetSha = values["target-sha"];
  const phase = values.phase;
  const expectedLabel = values["expected-label"];
  const otherLabel = values["other-label"];
  const serial = values.serial;
  const outputDir = values["output-dir"];
  if (!targetSha || !/^[0-9a-f]{40}$/u.test(targetSha)) {
    throw new Error("target-sha must be a lowercase 40-character commit SHA");
  }
  if (phase !== "before" && phase !== "after") {
    throw new Error("phase must be before or after");
  }
  if (!expectedLabel || !otherLabel || !serial || !outputDir) {
    throw new Error("expected-label, other-label, serial and output-dir are required");
  }
  await mkdir(outputDir, { recursive: true });

  const proofRoot = process.env.RUNNER_TEMP ?? "/tmp";
  const workspace = path.join(proofRoot, "menu-proof-agent-workspace");
  const chatCwd = path.join(proofRoot, "menu-proof-chat-cwd");
  await mkdir(workspace, { recursive: true });
  await writeFile(path.join(workspace, "README.md"), "# Menu proof agent workspace\n");
  await run("git", ["init", "-b", "main"], { cwd: workspace });
  await run("git", ["add", "README.md"], { cwd: workspace });
  await run(
    "git",
    [
      "-c",
      "user.name=Menu Proof",
      "-c",
      "user.email=menu-proof@example.invalid",
      "commit",
      "-m",
      "init",
    ],
    { cwd: workspace },
  );
  await mkdir(chatCwd, { recursive: true });
  // The scenario requires a chat working directory that is not a Git checkout.
  await run("git", ["-C", chatCwd, "rev-parse", "--git-dir"]).then(
    () => {
      throw new Error("chat cwd unexpectedly inside a Git repository");
    },
    () => undefined,
  );

  const abort = new AbortController();
  const instance = await createOpenClawTestInstance({
    name: "android-menu-proof",
    cwd: chatCwd,
    config: {
      gateway: { controlUi: { enabled: false } },
      cron: { enabled: false },
      agents: { defaults: { workspace } },
    },
    signal: abort.signal,
  });
  let setupCode = "";
  let passed = false;
  try {
    await instance.startGateway();
    const rpc = <T>(method: string, params: Record<string, unknown>) =>
      callGateway<T>({
        config: {},
        configPath: instance.configPath,
        url: instance.url,
        token: instance.gatewayToken,
        ignoreEnvUrlOverride: true,
        deviceIdentity: null,
        sharedStateMode: "read-only",
        method,
        params,
        signal: abort.signal,
        timeoutMs: 30_000,
      });
    await rpc("sessions.create", {
      agentId: "main",
      displayName: sessionTitle,
      cwd: chatCwd,
    });
    const setup = await rpc<{ setupCode: string }>("device.pair.setupCode", {
      publicUrl: instance.url,
      includeQr: false,
    });
    setupCode = setup.setupCode?.trim() ?? "";
    if (!setupCode) {
      throw new Error("missing-setup-code");
    }
    await run("adb", ["-s", serial, "reverse", `tcp:${instance.port}`, `tcp:${instance.port}`]);
    const driver = path.join(repo, "apps/android/scripts/menu-proof-driver.py");
    const driverCode = await new Promise<number>((resolve, reject) => {
      const child = spawn(
        "python3",
        [
          driver,
          "adb",
          serial,
          setupCode,
          phase,
          expectedLabel,
          otherLabel,
          outputDir,
          sessionTitle,
        ],
        { stdio: "inherit" },
      );
      child.once("error", reject);
      child.once("exit", (code) => resolve(code ?? 1));
    });
    if (driverCode !== 0) {
      throw new Error(`menu-proof-driver exited ${driverCode}`);
    }
    const manifest = {
      schema: 1,
      status: "passed",
      targetSha,
      phase,
      expectedLabel,
      otherLabel,
      session: { displayName: sessionTitle, cwd: chatCwd, agentWorkspace: workspace },
      emulator: {
        serial,
        avd: process.env.AVD_NAME ?? "MenuProof_API36",
        systemImage: process.env.SYSTEM_IMAGE ?? "system-images;android-36;google_apis;x86_64",
        deviceProfile: process.env.DEVICE_PROFILE ?? "pixel_2",
      },
      gateway: { url: instance.url },
      capturedAt: new Date().toISOString(),
      disclosure:
        "Headless Android emulator; synthetic local Gateway fixture with a synthetic session; no personal data.",
    };
    await writeFile(
      path.join(outputDir, "manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
    passed = true;
  } finally {
    try {
      let logs = instance.logs();
      for (const secret of [instance.gatewayToken, setupCode]) {
        if (secret) {
          logs = logs.split(secret).join("[redacted]");
        }
      }
      await writeFile(path.join(outputDir, "gateway.log"), logs);
    } catch {
      // Diagnostics must not mask the primary failure.
    }
    abort.abort();
    await instance.cleanup();
  }
  if (!passed) {
    process.exitCode = 1;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
