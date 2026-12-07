#!/usr/bin/env node
// Copied into each service repo as .harness/check.mjs by harness/sync/sync.mjs.
// Fails when a file or block copied from usehardal/harness was edited in this
// repo: it compares each copy with the SHA-256 recorded in .harness/sync.json.
// Edit the source in harness and run `node sync/sync.mjs` there instead.
// On a pull request it also checks the branch name, and warns about the PR's
// size and a route change without the Postman collection.
import { execFileSync } from "node:child_process";
import console from "node:console";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

export function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

// The block from its BEGIN marker line to its END marker line, inclusive, or
// null when the text has no complete block for this source file.
export function extractBlock(text, source) {
  const begin = text.indexOf(`<!-- BEGIN ${source}`);
  if (begin === -1) return null;
  const endMarker = `<!-- END ${source} -->`;
  const end = text.indexOf(endMarker, begin);
  if (end === -1) return null;
  return text.slice(begin, end + endMarker.length);
}

// A branch is named after its Linear issue: feature/dev-1234 or bug/dev-1234.
// Dependabot names its own branches; only a PR Dependabot opened passes with a
// dependabot/ name, so a person can't skip the rule with one.
const isWorkBranch = (branch, author) =>
  /^(feature|bug)\/dev-\d+$/.test(branch) || (branch.startsWith("dependabot/") && author === "dependabot[bot]");

// Repos with a `stage` branch. They take work branches into `stage`, which
// deploys to the stage environment, and let code reach the default branch only
// through a release PR from `stage`, or a hotfix: a bug/ branch with the
// `hotfix` label. The default branch may go into `stage`, to bring a release's
// merge commit or a hotfix back. The list lives in this hash-checked copy so a
// PR can't take its own repo off it unnoticed.
export const STAGE_REPOS = ["usehardal/beacon", "usehardal/virgo-api", "usehardal/sirius-api"];

export const isHotfix = (branch, { stage = false, base, defaultBranch, labels = [] } = {}) =>
  stage && Boolean(base) && base === defaultBranch && /^bug\/dev-\d+$/.test(branch) && labels.includes("hotfix");

// Returns null for an allowed head branch, and for no branch, which is a run
// outside a pull request. `pr` is pullRequest()'s result plus `stage`; the
// author falls back to `actor` when there is no event to read it from. A head
// named stage or after the default branch counts only from this repo, not a fork.
export function branchProblem(branch, actor, pr = {}) {
  if (!branch) return null;
  const { stage = false, base, defaultBranch, fork = false, author = actor } = pr;
  if (stage && base && base === defaultBranch) {
    if ((branch === "stage" && !fork) || isHotfix(branch, pr)) return null;
    return (
      `Code reaches ${defaultBranch} only through a release PR from stage. Open this PR into stage, ` +
      "or, for a hotfix, from a bug/dev-1234 branch with the hotfix label."
    );
  }
  if (stage && base === "stage" && defaultBranch && branch === defaultBranch && !fork) return null;
  if (isWorkBranch(branch, author)) return null;
  return `Branch ${branch} should be named after its Linear issue: feature/dev-1234 or bug/dev-1234.`;
}

// The pull request's base, labels, author and whether its head is a fork, and
// the repo's default branch, from the event GitHub Actions wrote for this run;
// empty outside a pull request. A re-run reads the event as it was when the
// run first started.
export function pullRequest(env = process.env) {
  if (!env.GITHUB_EVENT_PATH || !existsSync(env.GITHUB_EVENT_PATH)) return {};
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  const pr = event.pull_request;
  if (!pr) return {};
  return {
    base: pr.base?.ref,
    defaultBranch: event.repository?.default_branch,
    labels: (pr.labels ?? []).map((label) => label.name),
    author: pr.user?.login,
    fork: pr.head?.repo?.full_name !== event.repository?.full_name,
  };
}

// Harness CI runs this on its own pull requests; the repos run it in check().
// Returns the exit status: 1 for a head branch the rules above don't allow.
export function checkBranch(env = process.env, stage = STAGE_REPOS.includes(env.GITHUB_REPOSITORY)) {
  const pr = { ...pullRequest(env), stage };
  const branch = env.GITHUB_HEAD_REF;
  const problem = branchProblem(branch, env.GITHUB_ACTOR, pr);
  if (problem) {
    console.log(`::error title=Branch name::${problem}`);
    return 1;
  }
  if (isHotfix(branch, pr)) {
    console.log(`::warning title=Hotfix::This hotfix goes into ${pr.defaultBranch} without passing through stage.`);
  }
  return 0;
}

// The harness action plan's limit: past this many changed lines a PR is hard to
// review. Over it, CI warns and never fails.
export const PR_SIZE_LIMIT = 400;

// Lockfiles, snapshots, generated OpenAPI documents and harness copies don't
// count toward a PR's size.
const NOT_COUNTED = [
  /(^|\/)(bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/,
  /\.snap$/,
  /(^|\/)__snapshots__\//,
  /(^|\/)openapi\/[^/]+\.json$/,
  /^\.harness\//,
];

// Warnings for a PR's `git diff --numstat`, as [title, message, file] triples;
// file is set when the warning belongs on one changed file. `synced` lists the
// files harness copies into the repo; they don't count either.
export function diffWarnings(numstat, synced = []) {
  const changes = numstat
    .split("\n")
    .filter(Boolean)
    .map((row) => {
      const [added, deleted, path] = row.split("\t");
      return { path, lines: added === "-" ? 0 : Number(added) + Number(deleted) };
    });
  const warnings = [];

  const size = changes
    .filter(({ path }) => !synced.includes(path) && !NOT_COUNTED.some((pattern) => pattern.test(path)))
    .reduce((total, { lines }) => total + lines, 0);
  if (size > PR_SIZE_LIMIT) {
    warnings.push([
      "PR size",
      `This PR changes ${size} lines, not counting lockfiles, snapshots and generated files. ` +
        `Over ${PR_SIZE_LIMIT} is hard to review; split it if you can.`,
    ]);
  }

  const routes = changes.map(({ path }) => path).filter((path) => /(^|\/)routes\.ts$/.test(path));
  if (!changes.some(({ path }) => path.startsWith("postman/"))) {
    for (const path of routes) {
      warnings.push([
        "Postman",
        `This PR changes ${path} but nothing under postman/. ` +
          "An endpoint change updates the Postman collection in the same PR.",
        path,
      ]);
    }
  }
  return warnings;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/m;

// The line of `file` where the PR's first change starts, so the warning shows
// there in the PR's "Files changed". GitHub places it on the PR's head commit
// (the merge commit's second parent), so a line found in the merge commit is
// moved past what the base branch added or removed above it since the PR
// branched. 1 when the diff can't be read, and null when the PR deletes the
// file, since a line of it can't be shown.
function firstChangedLine(sha, file, cwd) {
  try {
    execFileSync("git", ["cat-file", "-e", `${sha}:${file}`], { cwd, stdio: "ignore" });
  } catch {
    return null;
  }
  const diff = (from, to) =>
    execFileSync("git", ["diff", "--unified=0", from, to, "--", file], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  try {
    const line = Number(HUNK.exec(diff(`${sha}^1`, sha))?.[3] ?? 1);
    let shift = 0;
    for (const [, oldStart, oldCount = "1", newStart, newCount = "1"] of diff(sha, `${sha}^2`).matchAll(
      new RegExp(HUNK.source, "gm"),
    )) {
      const start = Number(oldStart);
      const count = Number(oldCount);
      if (count === 0 ? start >= line : start > line) break;
      if (count > 0 && start + count - 1 >= line) return Math.max(1, Number(newStart));
      shift += Number(newCount) - count;
    }
    return Math.max(1, line + shift);
  } catch {
    return 1;
  }
}

// Workflow command property values escape these characters; messages escape
// only %, CR and LF.
const escapeData = (text) => text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
const escapeProperty = (text) => escapeData(text).replaceAll(":", "%3A").replaceAll(",", "%2C");

// On a pull request, GITHUB_SHA is the merge commit and actions/checkout fetched
// only that commit; one more level of history gives its first parent, the base.
// Warnings never fail the check, and a diff that can't be read is only noted.
export function warnOnDiff(env = process.env, synced = [], cwd = process.cwd()) {
  if (!env.GITHUB_BASE_REF || !env.GITHUB_SHA) return;
  let numstat;
  try {
    execFileSync("git", ["fetch", "--quiet", "--no-tags", "--depth=2", "origin", env.GITHUB_SHA], { cwd, stdio: "ignore" });
    numstat = execFileSync("git", ["diff", "--numstat", "--no-renames", `${env.GITHUB_SHA}^1`, env.GITHUB_SHA], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    console.log("::notice title=PR size::Couldn't read this pull request's diff, so its size and Postman changes weren't checked.");
    return;
  }
  for (const [title, message, file] of diffWarnings(numstat, synced)) {
    const line = file && firstChangedLine(env.GITHUB_SHA, file, cwd);
    const where = line ? `file=${escapeProperty(file)},line=${line},` : "";
    console.log(`::warning ${where}title=${title}::${escapeData(message)}`);
  }
}

function check(repoRoot) {
  const branchStatus = checkBranch();

  const statePath = join(repoRoot, ".harness", "sync.json");
  if (!existsSync(statePath)) {
    console.error(".harness/sync.json is missing; run `node sync/sync.mjs` in harness.");
    return 1;
  }
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  warnOnDiff(process.env, Object.keys(state.files ?? {}), repoRoot);
  const problems = [];

  for (const [path, hash] of Object.entries(state.files ?? {})) {
    const full = join(repoRoot, path);
    if (!existsSync(full)) problems.push(`${path} is missing.`);
    else if (sha256(readFileSync(full)) !== hash) problems.push(`${path} was changed.`);
  }
  for (const [path, { source, sha256: hash }] of Object.entries(state.blocks ?? {})) {
    const full = join(repoRoot, path);
    const block = existsSync(full) ? extractBlock(readFileSync(full, "utf8"), source) : null;
    if (block === null) problems.push(`${path} has no ${source} block.`);
    else if (sha256(block) !== hash) problems.push(`The ${source} block in ${path} was changed.`);
  }

  if (problems.length > 0) {
    console.error(`These copies no longer match usehardal/harness ${state.commit.slice(0, 7)}:`);
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error(
      "Revert them here. To change them, edit the source in usehardal/harness, run " +
        "`node sync/sync.mjs` from the workspace folder and open a PR in each changed repo " +
        "(into stage where the repo has one).",
    );
    return 1;
  }
  console.log(`Harness copies match usehardal/harness ${state.commit.slice(0, 7)}.`);
  return branchStatus;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(check(resolve(dirname(fileURLToPath(import.meta.url)), "..")));
}
