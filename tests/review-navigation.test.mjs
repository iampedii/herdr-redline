import assert from "node:assert/strict";
import { test, after } from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, renameSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { SourceTextModule, SyntheticModule } from "node:vm";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

// Runs production review state against real disposable git histories. Only the
// native controls and hosting writes are replaced; no network access is needed.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const temporary = mkdtempSync(join(tmpdir(), "redline-navigation-tests-"));
after(() => rmSync(temporary, { recursive: true, force: true }));
const gitConfig = join(temporary, "empty.gitconfig");
writeFileSync(gitConfig, "");
const env = { ...process.env, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" };
let context, writes = [], messages = [], shared = new Map();
const textState = () => ({ text: "", value() { return this.text; }, set_value(text) { this.text = text; }, focus() {} });
const synthetic = (values) => new SyntheticModule(Object.keys(values), function () {
  for (const [key, value] of Object.entries(values)) this.setExport(key, value);
});
const stub = new Proxy({}, { get: () => () => stub });
const native = () => stub;
const stubs = {
  "gpui-kit": synthetic({ div: native }),
  "gpui-base": synthetic({ v_flex: native, h_flex: native, TextareaState: { new: textState }, Textarea: {}, TextView: {}, Scrollbar: {}, ScrollHandle: { new: () => ({}) }, v_virtual_list: native, Popover: {} }),
  "herdr": synthetic({
    exec: async (cmd, args, options) => {
      assert.equal(cmd, "git");
      try { return { code: 0, stdout: git(options.cwd, args), stderr: "" }; }
      catch (e) { return { code: e.status, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") }; }
    },
    props: () => ({ redline: context }), shared: (key) => shared.get(key), setShared: (key, value) => shared.set(key, value),
    agents: () => [{ tab: "test-tab", address: "test-agent" }], hc: async (args) => { messages.push(args); return { code: 0 }; },
    theme: () => ({}), settings: () => ({}), readTextFile: async () => "[]", run() {},
  }),
  "./hosting.js": synthetic({
    refs: async () => ({ start: context.start, head: git(context.folder, ["rev-parse", "HEAD"]).trim() }),
    detail: async () => ({ threads: [], canApprove: true }), listDrafts: async () => null, status: async () => ({}),
    addDraft: async (_repo, _number, refs, anchor, body) => { writes.push({ refs, anchor, body }); return { id: "test-draft", local: true }; },
    lineComment: async (...args) => writes.push(args), submitReview: async (...args) => writes.push(args),
  }),
  "./launcher.js": synthetic({ councilTask: () => "council" }),
  "./panels.js": synthetic({ JOB_LOOK: {} }),
};
const modules = new Map();
async function load(path) {
  if (modules.has(path)) return modules.get(path);
  const module = new SourceTextModule(readFileSync(path, "utf8"), { identifier: path });
  modules.set(path, module);
  await module.link((specifier) => stubs[specifier] ?? load(resolve(dirname(path), specifier)));
  return module;
}
const reviewModule = await load(join(root, "mods/redline/diff.js"));
await reviewModule.evaluate();
const { Review } = reviewModule.namespace;
const { fileTree, reviewCommits } = modules.get(join(root, "mods/redline/navigation.js")).namespace;

function git(cwd, args) {
  return execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}
function fixture() {
  const folder = mkdtempSync(join(temporary, "repo-"));
  git(folder, ["init", "-q", "-b", "main"]);
  git(folder, ["config", "user.name", "Redline tests"]);
  git(folder, ["config", "user.email", "tests@example.invalid"]);
  const put = (name, body) => { mkdirSync(dirname(join(folder, name)), { recursive: true }); writeFileSync(join(folder, name), body); };
  const commit = (message) => { git(folder, ["add", "."]); git(folder, ["commit", "-qm", message]); return git(folder, ["rev-parse", "HEAD"]).trim(); };
  put("src/shared.js", "export const stable = 0;\n");
  const base = commit("base");
  git(folder, ["update-ref", "refs/remotes/origin/main", base]);
  git(folder, ["checkout", "-qb", "review"]);
  put("src/api/index.js", "export function request() {\n  return true;\n}\n");
  put("assets/icon.bin", Buffer.from([0, 1, 2]));
  const first = commit("add API\tand binary asset");
  renameSync(join(folder, "src/api/index.js"), join(folder, "src/api/service.js"));
  put("docs/guide.md", "# Guide\n");
  put("src/shared.js", "export const stable = 1;\n");
  const head = commit("rename API and add guide");
  return { folder, base, first, head, put, commit };
}
async function rig(f) {
  writes = []; messages = []; shared = new Map();
  context = { folder: f.folder, start: f.base, target: "main", branch: "review", provider: "github", host: "github.com", repo: "test/repo", number: 1, on: null, tab: "test-tab" };
  const queue = [];
  const cx = { notify() {}, timer: { every() {}, after() {} }, spawn(fn) { queue.push(Promise.resolve().then(() => fn(cx))); } };
  const drain = async () => { while (queue.length) await Promise.all(queue.splice(0)); };
  const review = new Review({ handle: {} }, cx);
  await drain();
  assert.equal(review.error, null);
  return { review, cx, drain };
}

test("tree groups nested folders, sums changes and preserves rename/binary metadata", () => {
  const renamed = { path: "src/api/service.js", oldPath: "src/api/index.js", add: 2, del: 1 };
  const rows = fileTree([renamed, { path: "src/ui/index.js", add: 4, del: 0 }, { path: "README.md", add: 1, del: 2 }, { path: "assets/icon.bin", binary: true, add: 0, del: 0 }]);
  assert.deepEqual(rows.filter((r) => r.path === "src").map(({ count, add, del }) => ({ count, add, del })), [{ count: 2, add: 6, del: 1 }]);
  assert.equal(rows.find((r) => r.path === renamed.path).file, renamed);
  assert.equal(rows.find((r) => r.path === "assets/icon.bin").file.binary, true);
  assert.equal(rows.find((r) => r.path === "src/api/service.js").depth, 2);
});
test("folded folders hide descendants without changing aggregate totals", () => {
  const files = [{ path: "src/a.js", add: 2, del: 3 }, { path: "src/nested/a.js", add: 1, del: 0 }, { path: "docs/a.md", add: 1, del: 0 }];
  const rows = fileTree(files, new Set(["src"]));
  assert.equal(rows.some((r) => r.path.startsWith("src/")), false);
  assert.equal(rows.find((r) => r.path === "src").count, 2);
  assert.equal(rows.some((r) => r.path === "docs/a.md"), true);
});
test("tree handles duplicate basenames, Unicode, tabs and prototype-like names", () => {
  const paths = ["__proto__/constructor.js", "constructor/index.js", "src/index.js", "é/with\ttab.js"];
  assert.deepEqual(fileTree(paths.map((path) => ({ path, add: 1, del: 0 }))).filter((r) => r.kind === "file").map((r) => r.path).sort(), paths.sort());
});
test("commit list and narrowed diff use real history, rename metadata and full parent SHAs", async () => {
  const f = fixture(), { review } = await rig(f);
  assert.deepEqual(review.commits.map((c) => c.sha), [f.first, f.head]);
  assert.equal(review.commits[0].title, "add API\tand binary asset");
  assert.equal(review.commits[0].parent, f.base);
  const remoteBefore = git(f.folder, ["rev-parse", "HEAD"]);
  await review.showCommit(f.first);
  assert.equal(review.head, f.head);
  assert.equal(review.diffHead, f.first);
  assert.equal(review.diffBase, f.base);
  assert.deepEqual(review.files.map((f) => f.path).sort(), ["assets/icon.bin", "src/api/index.js"]);
  await review.showCommit(f.head);
  assert.equal(review.files.find((f) => f.path === "src/api/service.js").oldPath, "src/api/index.js");
  assert.equal(git(f.folder, ["rev-parse", "HEAD"]), remoteBefore);
  await review.showCommit(null);
  assert.equal(review.diffBase, f.base);
  assert.equal(review.diffHead, f.head);
});
test("historical lines cannot create positioned comments or show current-head markers", async () => {
  const { review, cx, drain } = await rig(fixture());
  review.drafts = [{ id: "kept", local: true, anchor: { path: "src/shared.js", kind: "+", new: 1 }, body: "existing draft", head: review.head }];
  const drafts = review.drafts;
  await review.showCommit(review.commits[0].sha);
  review.open = "src/api/index.js"; await review.load(review.open);
  review.sel = { from: 1, to: 1 }; review.box.set_value("historical comment");
  assert.match(review.lineBlocked(), /All commits/);
  assert.equal(review.marks().size, 0);
  review.single(cx); review.addToReview(cx); await drain();
  assert.equal(writes.length, 0);
  assert.equal(review.drafts, drafts);
  await review.showCommit(null);
  assert.equal(review.lineBlocked(), null);
  assert.equal(review.drafts, drafts);
});
test("pending review submission still uses the full request anchors in a commit view", async () => {
  const { review, cx, drain } = await rig(fixture());
  const draft = { local: true, anchor: { path: "src/shared.js", kind: "+", new: 1 }, body: "kept", head: review.head };
  review.drafts = [draft];
  await review.showCommit(review.commits[0].sha);
  review.submit(cx); await drain();
  assert.equal(writes.length, 1);
  assert.equal(writes[0][3][0], draft);
});
test("council Open and Accept return to All commits and use cumulative anchors", async () => {
  const { review, cx, drain } = await rig(fixture());
  const finding = { path: "src/shared.js", side: "new", line: 1, body: "Review the stable value" };
  await review.showCommit(review.commits[0].sha);
  review.collapsed.add("src");
  review.openFinding(finding, cx); await drain();
  assert.equal(review.commit, null);
  assert.equal(review.open, finding.path);
  assert.equal(review.collapsed.has("src"), false);
  assert.equal(review.box.value(), finding.body);
  await review.showCommit(review.commits[0].sha);
  review.acceptFinding(finding, cx); await drain();
  assert.equal(review.commit, null);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].anchor.path, finding.path);
  assert.equal(writes[0].anchor.new, 1);
});
test("latest scope wins when diff reads complete out of order", async () => {
  const { review } = await rig(fixture());
  const original = review.git.bind(review);
  let release;
  review.git = async (args) => {
    if (args.includes("--numstat") && args.includes(review.commits[0].sha)) await new Promise((resolve) => { release = resolve; });
    return original(args);
  };
  const old = review.showCommit(review.commits[0].sha);
  await review.showCommit(null);
  release(); await old;
  assert.equal(review.commit, null);
  assert.equal(review.diffHead, review.head);
  assert.equal(review.scopeLoading, false);
});
test("stale worktree and pending-head guards remain active while browsing commits", async () => {
  const { review } = await rig(fixture());
  await review.showCommit(review.commits[0].sha);
  review.refs = { ...review.refs, head: "a-new-remote-head" };
  assert.match(review.blocked(), /latest commit/);
  assert.match(review.cantSubmit(), /latest commit/);
});
test("a rewritten history falls back to All commits instead of a removed selection", async () => {
  const f = fixture(), { review, cx, drain } = await rig(f);
  await review.showCommit(f.first);
  git(f.folder, ["checkout", "-qB", "replacement", f.base]);
  f.put("replacement.js", "new history\n"); f.commit("replacement");
  review.refresh(cx, true); await drain();
  assert.equal(review.commit, null);
  assert.deepEqual(review.files.map((f) => f.path), ["replacement.js"]);
  assert.match(review.note, /left this branch/);
});
test("merge commits compare against their first parent", async () => {
  const f = fixture();
  git(f.folder, ["checkout", "-qb", "side", f.base]);
  f.put("side.js", "side branch\n"); const side = f.commit("side commit");
  git(f.folder, ["checkout", "-q", "review"]);
  git(f.folder, ["merge", "--no-ff", "-qm", "merge side", "side"]);
  const { review } = await rig(f);
  const merge = review.commits.at(-1);
  assert.equal(merge.parent, f.head);
  assert.ok(review.commits.some((c) => c.sha === side));
  await review.showCommit(merge.sha);
  assert.deepEqual(review.files.map((f) => f.path), ["side.js"]);
});
test("history read failures are reported", async () => {
  await assert.rejects(reviewCommits(async () => ({ ok: false, err: "history unavailable" }), "base", "head"), /history unavailable/);
});
test("opening a finding cannot overwrite a newer commit selection", async () => {
  const { review, cx, drain } = await rig(fixture());
  const original = review.git.bind(review);
  let release, started;
  const waiting = new Promise((resolve) => { started = resolve; });
  review.git = async (args) => {
    if (args.includes("-U3") && args.includes("src/shared.js")) {
      started(); await new Promise((resolve) => { release = resolve; });
    }
    return original(args);
  };
  review.openFinding({ path: "src/shared.js", line: 1, side: "new", body: "old scope finding" }, cx);
  await waiting;
  await review.showCommit(review.commits[0].sha);
  release(); await drain();
  assert.equal(review.commit, review.commits[0].sha);
  assert.equal(review.fromFinding, null);
  assert.equal(review.sel, null);
});
test("an unchanged branch has an empty commit list and diff", async () => {
  const f = fixture();
  git(f.folder, ["checkout", "-q", f.base]);
  const { review } = await rig(f);
  assert.deepEqual(review.commits, []);
  assert.deepEqual(review.files, []);
  assert.equal(review.commit, null);
});
test("Ask AI includes the selected commit and that commit's code", async () => {
  const f = fixture(), { review, cx, drain } = await rig(f);
  await review.showCommit(f.first);
  review.open = "src/api/index.js"; await review.load(review.open);
  const index = review.rows.findIndex((row) => row.text.includes("return true"));
  assert.ok(index >= 0);
  review.sel = { from: index, to: index }; review.box.set_value("Explain this return value");
  review.ask(cx); await drain();
  assert.equal(messages.length, 1);
  assert.ok(messages[0][2].includes(f.first));
  assert.match(messages[0][2], /return true/);
  assert.match(messages[0][2], /Explain this return value/);
});
