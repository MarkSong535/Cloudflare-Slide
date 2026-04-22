import { cp, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const sourceDir = path.join(root, "node_modules", "pdfjs-dist", "build");
const targetDir = path.join(root, "public", "vendor");

await mkdir(targetDir, { recursive: true });

await Promise.all([
  cp(path.join(sourceDir, "pdf.mjs"), path.join(targetDir, "pdf.mjs")),
  cp(
    path.join(sourceDir, "pdf.worker.mjs"),
    path.join(targetDir, "pdf.worker.mjs"),
  ),
]);

console.log("Copied PDF.js runtime into public/vendor.");

