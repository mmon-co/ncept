import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("stored base resolutions and their Notebook overlays agree with replay over the Core suite", async () => {
  const run = Bun.spawn(
    [
      process.execPath,
      "test",
      "--preload",
      require.resolve("./resolution-oracle-preload"),
      "--path-ignore-patterns=**/resolution-oracle.test.ts",
      "test/",
    ],
    { cwd: fileURLToPath(new URL("../../", import.meta.url)), stdout: "pipe", stderr: "pipe", timeout: 50_000 },
  );
  const [code, stdout, stderr] = await Promise.all([
    run.exited,
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
  ]);
  if (code !== 0) throw new Error(stdout + stderr);
  expect(stdout).toContain("Base resolution oracle:");
  console.log(stdout.trim());
  expect(stdout).toContain("Notebook overlay oracle:");
}, 60_000);
