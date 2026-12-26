import { readdirSync, readFileSync, lstatSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";

export function notices(root: string, modules: Iterable<string>) {
  const packages = new Set<string>();
  for (const id of modules) {
    const path = id.split("?")[0].replaceAll("\\", "/");
    const marker = "/node_modules/";
    const i = path.lastIndexOf(marker);
    if (i < 0) continue;
    const parts = path.slice(i + marker.length).split("/");
    const name = parts.slice(0, parts[0].startsWith("@") ? 2 : 1).join("/");
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i.test(name))
      throw Error("Invalid bundled dependency path");
    const folder = path.slice(0, i + marker.length) + name;
    const dir = realpathSync(folder);
    if (!dir.startsWith(resolve(root, "node_modules") + sep))
      throw Error("Dependency outside installation");
    packages.add(dir);
  }
  if (!packages.size) throw Error("Browser module inventory is empty");
  const sections = [
    readFileSync(join(root, "NOTICE"), "utf8").trimEnd(),
    readFileSync(join(root, "LICENSE"), "utf8"),
    "Inter",
    readFileSync(join(root, "src/frontend/public/fonts/LICENSE"), "utf8"),
  ];
  for (const dir of [...packages].sort()) {
    const meta = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const docs = readdirSync(dir)
      .filter((s) => /^(license|licence|copying|notice)(\.(txt|md))?$/i.test(s))
      .sort();
    if (!docs.some((s) => !/^(notice)/i.test(s)))
      throw Error("License missing for " + meta.name);
    sections.push(meta.name + " " + meta.version);
    for (const file of docs) {
      const path = join(dir, file);
      if (!lstatSync(path).isFile()) throw Error("Invalid notice");
      sections.push(readFileSync(path, "utf8"));
    }
  }
  return sections.join("\n\n");
}
