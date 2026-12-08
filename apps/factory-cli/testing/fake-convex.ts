import { appendFileSync } from "node:fs";

let stdin = "";
for await (const chunk of process.stdin) stdin += chunk.toString();

const record = process.env.FAKE_CONVEX_RECORD;
if (record) {
  appendFileSync(
    record,
    `${JSON.stringify({
      args: process.argv.slice(2),
      cwd: process.cwd(),
      deployKey: process.env.CONVEX_DEPLOY_KEY,
      convexSettings: Object.keys(process.env).filter((name) => name.startsWith("CONVEX_")),
      stdin,
    })}\n`,
  );
}

console.log(`fake convex ${process.argv.slice(2).join(" ")}`);
console.log(`deploy key ${process.env.CONVEX_DEPLOY_KEY ?? "none"}`);
console.error(`stdin ${stdin}`);

const failOn = process.env.FAKE_CONVEX_FAIL_ON;
if (failOn && process.argv.includes(failOn)) {
  console.error("Error: the deployment refused the change");
  process.exit(1);
}
