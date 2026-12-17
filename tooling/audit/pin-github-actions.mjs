#!/usr/bin/env node
/**
 * Replace `owner/repo@vN` with `owner/repo@<sha> # vN` in workflow files.
 * Resolves tag SHAs via GitHub API (unauthenticated; rate-limited).
 */
import { readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const ghDir = join(root, ".github");

function walk(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, acc);
    else if (name.endsWith(".yml") || name.endsWith(".yaml")) acc.push(p);
  }
  return acc;
}

const shaCache = new Map();

async function resolveSha(owner, repo, version) {
  const key = `${owner}/${repo}@v${version}`;
  if (shaCache.has(key)) return shaCache.get(key);
  const urls = [
    `https://api.github.com/repos/${owner}/${repo}/git/ref/tags/v${version}`,
    `https://api.github.com/repos/${owner}/${repo}/commits/v${version}`,
  ];
  for (const url of urls) {
    const res = await fetch(url, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "beautonomi-pin-actions" },
    });
    if (!res.ok) continue;
    const data = await res.json();
    let sha = data.object?.sha;
    if (data.object?.type === "tag" && sha) {
      const tagRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/git/tags/${sha}`, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": "beautonomi-pin-actions" },
      });
      if (tagRes.ok) {
        const tag = await tagRes.json();
        sha = tag.object?.sha ?? sha;
      }
    }
    if (!sha && data.sha) sha = data.sha;
    if (sha) {
      shaCache.set(key, sha);
      return sha;
    }
  }
  throw new Error(`Could not resolve ${key}`);
}

const useRe = /^(\s*(?:-\s*)?uses:\s*)([^\s#]+?)@(v\d+)\s*$/gm;

async function main() {
  const files = walk(ghDir);
  for (const file of files) {
    let text = readFileSync(file, "utf8");
    const pending = [...text.matchAll(useRe)];
    for (const m of pending) {
      const [, prefix, slug, ver] = m;
      if (slug.startsWith("./")) continue;
      const [owner, repo] = slug.split("/");
      if (!owner || !repo) continue;
      const sha = await resolveSha(owner, repo, ver.slice(1));
      const replacement = `${prefix}${slug}@${sha} # ${ver}`;
      text = text.replace(m[0], replacement);
    }
    writeFileSync(file, text);
    console.log("pinned", file.replace(root + "\\", "").replace(root + "/", ""));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});