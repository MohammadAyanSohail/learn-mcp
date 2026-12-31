import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// Builds ONE widget, named by --mode, into a single HTML file with its script and styles inside.
// The sandbox the host draws it in may not fetch anything from outside, so it must carry everything.
export default defineConfig(({ mode }) => ({
	root: import.meta.dirname,
	plugins: [react(), viteSingleFile()],
	build: {
		outDir: "dist",
		// Each widget is its own build, so one must not delete the others.
		emptyOutDir: false,
		// The colours use CSS light-dark(), which follows the theme the host sets. For older browsers the
		// build would rewrite it to follow the computer's setting instead, so target browsers that have it.
		cssTarget: ["chrome123", "edge123", "firefox120", "safari17.5"],
		rollupOptions: { input: `${import.meta.dirname}/${mode}.html` },
	},
}));
