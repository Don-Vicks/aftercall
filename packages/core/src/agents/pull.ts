import type { DealCheck } from "../followups/deal.ts";

/**
 * Whether a pull request is finished work on a paid action item, read from GitHub's public
 * API. Unlike the link on a completed item (`work.ts`), which is only the agent's word, this
 * is checked, because the owner releases money on it.
 *
 * Green CI alone isn't proof: a pull request can edit the workflow that tests it. So one that
 * touches `.github/` never passes here, and the owner still reads the work before releasing.
 */
export interface PullEvidence {
  url: string;
  repo: string;
  author: string;
  /** ISO 8601. */
  createdAt: string;
  state: "open" | "merged" | "closed";
  draft: boolean;
  /** The job ids its description names (`JobTerms.escrowId`), each once. */
  jobs: string[];
  base: string;
  defaultBranch: string;
  headSha: string;
  files: string[];
  /** False when GitHub has more files or check runs than were read, so nothing can be concluded. */
  complete: boolean;
  runs: { name: string; app: string; status: string; conclusion: string | null }[];
}

export interface PullRules {
  /** The job's escrow id. The pull request must name it and no other, so one piece of work is paid once. */
  job: string;
  repo: string;
  github: string;
  requiredChecks: string[];
  /** Milliseconds since 1970: the work must be opened after this, so old work can't be sold again. */
  notBefore: number;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** A check passes when every run of that name came from GitHub Actions and succeeded. */
function checkState(p: PullEvidence, name: string): DealCheck {
  const runs = p.runs.filter((r) => r.name === name);
  const bad = runs.find((r) => r.app !== "github-actions" || r.status !== "completed" || r.conclusion !== "success");
  const detail = runs.length === 0 ? "Hasn't run on this commit" : !bad ? "Passed" : bad.app !== "github-actions" ? `Reported by ${bad.app}, not GitHub Actions` : (bad.conclusion ?? bad.status);
  return { label: `CI: ${name}`, ok: runs.length > 0 && !bad, detail };
}

export function pullChecks(p: PullEvidence, rules: PullRules): DealCheck[] {
  const ci = p.files.filter((f) => same(f.slice(0, 8), ".github/"));
  return [
    { label: "Repository", ok: same(p.repo, rules.repo), detail: p.repo },
    { label: "Opened by the agent", ok: same(p.author, rules.github), detail: p.author },
    { label: "For this job only", ok: p.jobs.length === 1 && p.jobs[0] === rules.job, detail: p.jobs.length === 0 ? `Its description doesn't name ${rules.job}` : `Names ${p.jobs.join(", ")}` },
    { label: "New work", ok: Date.parse(p.createdAt) >= rules.notBefore, detail: `Opened ${p.createdAt}` },
    { label: "Ready to merge or merged", ok: !p.draft && p.state !== "closed" && p.base === p.defaultBranch, detail: p.draft ? "Still a draft" : `${p.state}, into ${p.base}` },
    { label: "Read in full", ok: p.complete, detail: p.complete ? `${p.files.length} files, commit ${p.headSha.slice(0, 7)}` : "Too big to check here" },
    { label: "Leaves CI alone", ok: ci.length === 0, detail: ci.length === 0 ? "No change under .github/" : `Changes ${ci[0]}` },
    ...rules.requiredChecks.map((name) => checkState(p, name)),
  ];
}

/** Every job id in a pull request's description, each once. */
export const jobsNamed = (body: string): string[] => [...new Set(body.match(/\b\d{1,20}:job:[\w-]+:\d+\b/g) ?? [])];

const PULL_URL = /^https:\/\/github\.com\/([a-z\d][a-z\d-]{0,38}\/[\w.-]{1,100})\/pull\/(\d{1,9})\/?$/i;

/** Reads a public pull request, its files and its check runs. No sign-in; three requests. */
export async function readPull(url: string, fetchImpl: typeof fetch = fetch): Promise<PullEvidence> {
  const m = PULL_URL.exec(url);
  if (!m) throw new Error("That isn't a GitHub pull request link.");
  const get = async <T>(path: string): Promise<T> => {
    const res = await fetchImpl(`https://api.github.com/repos/${m[1]}/${path}`, { headers: { accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(20_000) });
    if (res.status === 404) throw new Error("GitHub has no such pull request, or it isn't public.");
    if (!res.ok) throw new Error(`GitHub answered ${res.status}, so the work couldn't be checked.`);
    return (await res.json()) as T;
  };
  const pull = await get<{
    html_url: string;
    user: { login: string } | null;
    created_at: string;
    state: string;
    merged_at: string | null;
    draft?: boolean;
    body: string | null;
    changed_files: number;
    base: { ref: string; repo: { full_name: string; default_branch: string } };
    head: { sha: string };
  }>(`pulls/${m[2]}`);
  const [files, checks] = await Promise.all([
    get<{ filename: string; previous_filename?: string }[]>(`pulls/${m[2]}/files?per_page=100`),
    get<{ total_count: number; check_runs: { name: string; status: string; conclusion: string | null; app: { slug: string } | null }[] }>(`commits/${pull.head.sha}/check-runs?per_page=100`),
  ]);
  return {
    url: pull.html_url,
    repo: pull.base.repo.full_name,
    author: pull.user?.login ?? "",
    createdAt: pull.created_at,
    state: pull.merged_at ? "merged" : pull.state === "open" ? "open" : "closed",
    draft: pull.draft ?? false,
    jobs: jobsNamed(pull.body ?? ""),
    base: pull.base.ref,
    defaultBranch: pull.base.repo.default_branch,
    headSha: pull.head.sha,
    // A renamed file counts under both names, so moving a workflow away shows too.
    files: files.flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename])),
    complete: files.length === pull.changed_files && checks.check_runs.length === checks.total_count,
    runs: checks.check_runs.map((r) => ({ name: r.name, app: r.app?.slug ?? "", status: r.status, conclusion: r.conclusion })),
  };
}
