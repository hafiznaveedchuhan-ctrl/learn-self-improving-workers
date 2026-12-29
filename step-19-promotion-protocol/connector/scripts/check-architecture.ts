import { readdirSync, readFileSync } from "node:fs";
for (const file of readdirSync("src", {
  recursive: true,
  encoding: "utf8",
}).filter((p) => p.endsWith(".ts"))) {
  const source = readFileSync("src/" + file, "utf8");
  if (
    file !== "tenant.ts" &&
    /['"]pg['"]|set_config\(|HYPERDRIVE|['"]BEGIN['"]/.test(source)
  )
    throw Error("Database boundary: " + file);
  if (
    /step-\d\d-.*\/src|window\.openai|@modelcontextprotocol\/sdk|McpAgent/.test(
      source,
    )
  )
    throw Error("Portability: " + file);
  if (file.startsWith("ap") && /\b(insert into|update \w+ set|delete from)\b/i.test(source))
    throw Error("The AP tools only read: " + file);
  if (file !== "draft.ts" && /idFromName\(/.test(source))
    throw Error("Draft boundary: " + file);
}
console.log("Architecture checks passed");
