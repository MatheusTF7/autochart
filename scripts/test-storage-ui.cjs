const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

async function main() {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "autochart-storage-ui-")));
  try {
    const env = { ...process.env, AUTOCHART_STORAGE_TEST_ROOT: temp };
    delete env.ELECTRON_RUN_AS_NODE;
    let output = "";
    const child = spawn(require("electron"), [path.join(__dirname, "test-storage-electron.cjs")], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const forward = (chunk) => { const text = chunk.toString(); output += text; process.stdout.write(text); };
    child.stdout.on("data", forward); child.stderr.on("data", forward);
    const timeout = setTimeout(() => child.kill(), 90000);
    let code;
    try { code = await new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve); }); }
    finally { clearTimeout(timeout); }
    if (code !== 0 || !output.includes("[storage-electron] passed")) throw new Error(`Storage Electron test failed (exit ${code}).`);
  } finally {
    if (!path.basename(temp).startsWith("autochart-storage-ui-") || path.dirname(temp) !== await fs.realpath(os.tmpdir())) throw new Error("Unexpected storage test cleanup path.");
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
