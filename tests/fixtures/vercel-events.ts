/** Shapes taken from real Vercel /v3/deployments/{id}/events responses. */

export const NEXT_TS_FAILURE = [
  { type: "command", payload: { date: 1, deploymentId: "dpl_1", id: "1", serial: "1", text: "Running \"npm run build\"" } },
  { type: "stdout", payload: { date: 2, deploymentId: "dpl_1", id: "2", serial: "2", text: "\u001b[36m▲ Next.js 16.5.1\u001b[0m" } },
  { type: "stdout", payload: { date: 3, deploymentId: "dpl_1", id: "3", serial: "3", text: "   Creating an optimized production build ..." } },
  { type: "stderr", payload: { date: 4, deploymentId: "dpl_1", id: "4", serial: "4", text: "Failed to compile." } },
  { type: "stderr", payload: { date: 5, deploymentId: "dpl_1", id: "5", serial: "5", text: "" } },
  { type: "stderr", payload: { date: 6, deploymentId: "dpl_1", id: "6", serial: "6", text: "./app/api/billing/route.ts:23:11" } },
  { type: "stderr", payload: { date: 7, deploymentId: "dpl_1", id: "7", serial: "7", text: "Type error: Argument of type 'string' is not assignable to parameter of type 'number'." } },
  { type: "stderr", payload: { date: 8, deploymentId: "dpl_1", id: "8", serial: "8", text: "  21 |   const amount = body.amount;" } },
  { type: "stderr", payload: { date: 9, deploymentId: "dpl_1", id: "9", serial: "9", text: "> 23 |   await charge(amount);" } },
  { type: "exit", payload: { date: 10, deploymentId: "dpl_1", id: "10", serial: "10", text: "Error: Command \"next build\" exited with 1" } },
];

/** The flat variant the API also emits. */
export const FLAT_SHAPE = [
  { type: "stderr", date: 1, deploymentId: "dpl_2", id: "1", serial: "1", level: "error", text: "Module not found: Can't resolve 'stripe'" },
  { type: "exit", date: 2, deploymentId: "dpl_2", id: "2", serial: "2", text: "Error: Command \"next build\" exited with 1" },
];

export const MISSING_ENV_VAR = [
  { type: "stderr", payload: { date: 1, deploymentId: "dpl_3", id: "1", serial: "1", text: "Error: supabaseUrl is required." } },
  { type: "exit", payload: { date: 2, deploymentId: "dpl_3", id: "2", serial: "2", text: "Error: Command \"next build\" exited with 1" } },
];

export const OOM = [
  { type: "stderr", payload: { date: 1, deploymentId: "dpl_4", id: "1", serial: "1", text: "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory" } },
];

export const FLAKE = [
  { type: "stderr", payload: { date: 1, deploymentId: "dpl_5", id: "1", serial: "1", text: "npm ERR! network ECONNRESET" } },
];

export const TSC_STYLE = [
  { type: "stderr", payload: { date: 1, deploymentId: "dpl_6", id: "1", serial: "1", text: "lib/stripe.ts(12,5): error TS2554: Expected 2 arguments, but got 1." } },
];

export const REPEATED_BLOCK = [
  ...Array.from({ length: 6 }, (_, i) => ({
    type: "stderr",
    payload: { date: i, deploymentId: "dpl_7", id: String(i), serial: String(i), text: "Type error: Duplicate identifier 'x'." },
  })),
];

/** Build logs echo things their authors did not mean to echo. */
export const LEAKY_LOG = [
  { type: "stdout", payload: { date: 1, deploymentId: "dpl_8", id: "1", serial: "1", text: "env: GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789" } },
  { type: "stderr", payload: { date: 2, deploymentId: "dpl_8", id: "2", serial: "2", text: "Failed to compile." } },
  { type: "stderr", payload: { date: 3, deploymentId: "dpl_8", id: "3", serial: "3", text: "connecting to postgres://admin:supersecretpw@db.host:5432/app" } },
  { type: "stderr", payload: { date: 4, deploymentId: "dpl_8", id: "4", serial: "4", text: "key eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.abcdefghijklmnop" } },
];

export const CLEAN_BUILD = [
  { type: "command", payload: { date: 1, deploymentId: "dpl_9", id: "1", serial: "1", text: "Running \"npm run build\"" } },
  { type: "stdout", payload: { date: 2, deploymentId: "dpl_9", id: "2", serial: "2", text: "✓ Compiled successfully" } },
  { type: "stdout", payload: { date: 3, deploymentId: "dpl_9", id: "3", serial: "3", text: "Build Completed" } },
];
