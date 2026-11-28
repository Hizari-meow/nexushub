import fs from "node:fs";
import path from "node:path";

function walkMarkdown(dir) {
  let out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out = out.concat(walkMarkdown(full));
    } else if (entry.name.endsWith(".md")) {
      out.push(full);
    }
  }
  return out;
}

const files = ["README.md", ...walkMarkdown("docs")];
let brokenCount = 0;

for (const file of files) {
  const raw = fs.readFileSync(file, "utf8");
  let inFence = false;
  const lines = raw.split("\n");

  lines.forEach((line, idx) => {
    const trimmed = line.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("````")) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;

    // Loại bỏ inline code span (`...`) để không bắt nhầm ví dụ XSS như `[x](javascript:alert(1))`
    const sanitizedLine = line.replace(/`[^`]*`/g, "");
    const linkRegex = /\[[^\]]*\]\(([^)]+)\)/g;
    let match;
    while ((match = linkRegex.exec(sanitizedLine)) !== null) {
      const target = match[1].split("#")[0].trim();
      if (
        !target ||
        target.startsWith("http://") ||
        target.startsWith("https://") ||
        target.startsWith("mailto:") ||
        target.startsWith("#")
      ) {
        continue;
      }
      if (target.startsWith("file://")) {
        console.error(`${file}:${idx + 1} -> FORBIDDEN file:// link: ${match[1]}`);
        brokenCount++;
        continue;
      }
      const resolved = path.resolve(path.dirname(file), target);
      if (!fs.existsSync(resolved)) {
        console.error(`${file}:${idx + 1} -> BROKEN link: ${match[1]} (resolved: ${resolved})`);
        brokenCount++;
      }
    }
  });
}

if (brokenCount > 0) {
  console.error(`Found ${brokenCount} broken or invalid markdown links.`);
  process.exit(1);
}

console.log(`Checked ${files.length} markdown files: 0 broken links.`);
