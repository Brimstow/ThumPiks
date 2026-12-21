import { defineRailway, github, project, service } from "railway/iac";

// Named partial: this repo only owns `thumbnail-maker-studio`.
// Postgres and Redis (plus their persistent volumes) are managed outside IaC
// so omitted resources can never be planned for destruction.
export const partial = "thumbnail-maker-studio";

export default defineRailway((ctx) => {
  const isProd = ctx.isEnvironment("production");

  const app = service("thumbnail-maker-studio", {
    source: github("Brimstow/ThumPiks", {
      branch: isProd ? "main" : "staging",
      checkSuites: true,
      rootDirectory: "/",
    }),
    build: {
      builder: "RAILPACK",
      buildEnvironment: "V3",
      buildCommand:
        "cd thumpiks && npm ci && npx prisma generate && npm run build && npx tsc prisma/seed.ts --outDir dist/prisma --esModuleInterop --resolveJsonModule --skipLibCheck",
      watchPatterns: [
        "thumpiks/**",
        "!thumpiks/client/**",
        "!thumpiks/**/*.md",
      ],
    },
    preDeploy: "cd thumpiks && npx prisma migrate deploy",
    start: "cd thumpiks && node dist/server.js",
    healthcheck: "/health",
    healthcheckTimeout: 300,
    replicas: { "us-west2": 1 },
    deploy: {
      drainingSeconds: 30,
      preDeployTimeoutSeconds: 300,
      restartPolicyType: "ON_FAILURE",
      restartPolicyMaxRetries: 10,
    },
  });

  return project("divine-wonder", {
    variables: { managed: false },
    resources: [app],
  });
});
