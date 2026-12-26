// Lets TypeScript accept `import html from "file.html?raw"` (Vite gives the file's text).
declare module "*?raw" {
  const text: string;
  export default text;
}
