// 把上游 ui/ 用 esbuild 打出来的两个 IIFE bundle 拷到 public/static/。
// 页面模板里引用 /static/jsonforms.bundle.js 与 /static/e2ee.bundle.js。
import { cp, mkdir, readdir, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(root, "ui", "dist");
const target = join(root, "public", "static");

if (!existsSync(source)) {
  console.error(
    `[build-ui] 缺少 ${source}\n` +
      `  先跑一次：cd ui && npm install && npm run build\n` +
      `  （仓库不会提交 dist 产物，CI 里由 Dockerfile 的 node 阶段构建）`,
  );
  process.exit(1);
}

await mkdir(target, { recursive: true });
const entries = await readdir(source);
let copied = 0;

for (const name of entries) {
  if (name.startsWith(".")) continue;
  const from = join(source, name);
  const info = await stat(from);
  if (!info.isFile()) continue;
  await cp(from, join(target, name));
  copied += 1;
  console.log(`[build-ui] ${name} -> public/static/${name}`);
}

if (copied === 0) {
  console.error("[build-ui] ui/dist 是空的，构建产物没有生成");
  process.exit(1);
}
console.log(`[build-ui] 完成，共 ${copied} 个文件`);
