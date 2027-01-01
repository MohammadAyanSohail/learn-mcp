// Builds every widget into one self-contained HTML file in widgets/dist, which src/widgets.ts puts
// into the Worker. npm runs this before dev, test, build and deploy.
import { statSync } from "node:fs";
import { build } from "vite";

for (const widget of ["orders", "chart", "form", "report"]) {
  await build({ configFile: "widgets/vite.config.ts", mode: widget, logLevel: "warn" });
  console.log(`widgets/dist/${widget}.html  ${Math.round(statSync(`widgets/dist/${widget}.html`).size / 1024)} kB`);
}
