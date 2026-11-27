import fs from "node:fs";
import path from "node:path";

// Kiểm tra cấm tuyệt đối các gói @tiptap-pro/* (RSK-013) trong toàn bộ package.json
const roots = ["package.json"];
for (const dir of ["apps", "packages"]) {
  const fullDir = path.resolve(dir);
  if (!fs.existsSync(fullDir)) continue;
  for (const entry of fs.readdirSync(fullDir)) {
    const pkgPath = path.join(fullDir, entry, "package.json");
    if (fs.existsSync(pkgPath)) roots.push(pkgPath);
  }
}

const forbiddenPrefixes = ["@tiptap-pro/"];
let violations = 0;

for (const file of roots) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  const allDeps = { ...raw.dependencies, ...raw.devDependencies };
  for (const depName of Object.keys(allDeps)) {
    if (forbiddenPrefixes.some((prefix) => depName.startsWith(prefix))) {
      console.error(`FORBIDDEN DEPENDENCY in ${file}: ${depName} (violates RSK-013 MIT-only policy)`);
      violations++;
    }
  }
}

if (violations > 0) {
  process.exit(1);
}
console.log(`Checked ${roots.length} package manifests: 0 forbidden dependencies.`);
