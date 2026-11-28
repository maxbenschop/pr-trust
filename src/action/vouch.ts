/**
 * The comment commands: a maintainer edits the project's own Vouch list from a pull request
 * or issue, and the pull request is checked again.
 *
 * - `/vouch [@login]` adds an account (the pull request's author when none is named).
 * - `/denounce @login [reason]` denounces one, replacing any vouch for it.
 * - `/unvouch @login` removes a vouch.
 *
 * When the default branch only takes pull requests, the change goes into a pull request
 * instead.
 *
 * The comment body is untrusted input. Only its first line is looked at. Nothing from it
 * reaches an API path except a login that passed `isLogin`; a denouncement's reason, from a
 * maintainer, reaches the list and replies only after `cleanReason` made it one plain line.
 */
import { VOUCH_FILE_CANDIDATES } from "../engine/config.ts";
import { addVouch, cleanReason, denounce, denounceEntry, isLogin, removeVouch, vouchEntry } from "../engine/vouchfile.ts";
import type { GitHubClient } from "../github/client.ts";
import { GitHubError } from "../github/client.ts";
import { isBotAccount, loadRules, pullRequestFromApi, runCheck, WRITE_PERMISSIONS, type CheckResult } from "./check.ts";

export type Verb = "vouch" | "denounce" | "unvouch";

/**
 * A comment command. `/vouch` may leave out the account (`null`: the pull request's
 * author); the others must name it. `invalid`: the command, followed by something that is
 * not what it takes.
 */
export type Command =
  | { kind: "vouch"; target: string | null }
  | { kind: "denounce"; target: string; reason: string | null }
  | { kind: "unvouch"; target: string }
  | { kind: "invalid"; verb: Verb };

/** Where a new list goes when the project has none yet, as Vouch does. */
export const NEW_LIST_PATH = ".github/VOUCHED.td";

const USAGE: Record<Verb, string> = {
  vouch: "`/vouch` takes one GitHub username, like `/vouch @octocat`.",
  denounce: "`/denounce` takes a GitHub username and an optional reason, like `/denounce @octocat spam pull requests`.",
  unvouch: "`/unvouch` takes one GitHub username, like `/unvouch @octocat`.",
};

/**
 * Reads the command from the first line of a comment: `/vouch`, `/vouch @login`,
 * `/denounce @login reason`, `/unvouch @login` (the `@` is optional). Returns null for
 * anything else.
 */
export function parseCommand(body: unknown): Command | null {
  if (typeof body !== "string") return null;
  const first = (body.split("\n", 1)[0] ?? "").trim();
  const match = /^\/(vouch|denounce|unvouch)(?:[ \t]+(.*))?$/.exec(first);
  if (!match) return null;
  const verb = match[1] as Verb;
  const [word = "", ...rest] = (match[2] ?? "").trim().split(/[ \t]+/);
  const login = word.startsWith("@") ? word.slice(1) : word;
  const invalid = { kind: "invalid", verb } as const;

  if (verb === "denounce") return isLogin(login) ? { kind: "denounce", target: login, reason: cleanReason(rest.join(" ")) } : invalid;
  if (rest.length > 0) return invalid;
  if (verb === "vouch" && word === "") return { kind: "vouch", target: null };
  if (!isLogin(login)) return invalid;
  return verb === "vouch" ? { kind: "vouch", target: login } : { kind: "unvouch", target: login };
}

type Account = { login?: string; type?: string } | null | undefined;

/** The parts of an `issue_comment` event payload this reads. */
export type CommentEvent = {
  action?: string;
  comment?: { id?: number; body?: string; user?: Account };
  issue?: { number?: number; user?: Account; pull_request?: unknown };
  sender?: Account;
};

/**
 * - `ignored`: not a command, or not from someone allowed to use it; nothing was done.
 * - `vouched`, `denounced`, `unvouched`: the list was changed.
 * - `already-vouched`, `already-denounced`, `not-vouched`: it said so already; nothing was
 *   written.
 * - `proposed`: the default branch only takes pull requests, so one making the change is
 *   open (opened now, or already open); merging it finishes the job.
 * - `refused`: a command from a maintainer that cannot be carried out; they were told why.
 * - `failed`: the list could not be read or written; they were told what to do instead.
 */
export type CommandOutcome =
  | "ignored"
  | "vouched"
  | "already-vouched"
  | "denounced"
  | "already-denounced"
  | "unvouched"
  | "not-vouched"
  | "proposed"
  | "refused"
  | "failed";

export type CommandResult = {
  /** The command that was given, or null if the comment was not one. */
  verb: Verb | null;
  outcome: CommandOutcome;
  reason: string;
  /** The pull request check run after the change, if any. */
  check: CheckResult | null;
  warnings: string[];
};

export type CommandInput = {
  repo: string;
  event: CommentEvent;
  configPath: string;
  dryRun: boolean;
  log?: (message: string) => void;
};

/** What a command does to the list, and how to talk about it. */
type Change = {
  verb: Verb;
  login: string;
  apply(text: string | null): { kind: "write"; text: string } | { kind: "unchanged" } | { kind: "denounced" };
  /** Says what the change does to `path`, given the list's text: "add `x` to `path`" (or, `past`, "added ..."). */
  what(text: string | null, path: string, past?: boolean): string;
  /** The same, as an instruction for a person: "add the line `x` to `path`". */
  byHand(text: string | null, path: string): string;
  /** Outcome when the list changed, and when it said so already. */
  done: CommandOutcome;
  unchanged: CommandOutcome;
  /** Present tense for "already ..." and dry-run messages: "already vouched for". */
  unchangedText: string;
  commit: string;
  title: string;
  /** For "#42 to ... is already open". */
  purpose: string;
  /** What merging a proposal does, after "Merging it ...". */
  effect(text: string | null, path: string): string;
};

function changeFor(command: Exclude<Command, { kind: "invalid" }>, login: string, commenter: string, number: number): Change {
  const by = (verbed: string) => `@${commenter} ${verbed} @${login} with /${command.kind} in #${number}.\n`;
  const code = (s: string) => `\`${s.replaceAll("`", "'")}\``;
  switch (command.kind) {
    case "vouch":
      return {
        verb: "vouch",
        login,
        apply: (text) => {
          const edit = addVouch(text, login);
          return edit.result === "added" ? { kind: "write", text: edit.text } : { kind: edit.result === "denounced" ? "denounced" : "unchanged" };
        },
        what: (text, path, past) => `${past ? "added" : "add"} ${code(vouchEntry(text, login))} to ${code(path)}`,
        byHand: (text, path) => `add the line ${code(vouchEntry(text, login))} to ${code(path)}`,
        done: "vouched",
        unchanged: "already-vouched",
        unchangedText: "already vouched for",
        commit: `Vouch for @${login}\n\n${by("vouched for")}`,
        title: `Vouch for @${login}`,
        purpose: `to vouch for ${code(login)}`,
        effect: (text, path) => `adds ${code(vouchEntry(text, login))} to ${code(path)}, so ${code(login)}'s pull requests pass the contributor check`,
      };
    case "denounce": {
      const reason = command.reason;
      return {
        verb: "denounce",
        login,
        apply: (text) => {
          const edit = denounce(text, login, reason);
          return edit.result === "denounced" ? { kind: "write", text: edit.text } : { kind: "unchanged" };
        },
        what: (text, path, past) => `${past ? "added" : "add"} ${code(denounceEntry(text, login, reason))} to ${code(path)}`,
        byHand: (text, path) =>
          `add the line ${code(denounceEntry(text, login, reason))} to ${code(path)} (and remove any line vouching for ${code(login)})`,
        done: "denounced",
        unchanged: "already-denounced",
        unchangedText: "already denounced",
        commit: `Denounce @${login}\n\n${by("denounced")}`,
        title: `Denounce @${login}`,
        purpose: `to denounce ${code(login)}`,
        effect: (text, path) =>
          `adds ${code(denounceEntry(text, login, reason))} to ${code(path)} (and removes any line vouching for them), ` +
          `so ${code(login)}'s pull requests are handled as denounced (\`on_denounced\`)`,
      };
    }
    case "unvouch":
      return {
        verb: "unvouch",
        login,
        apply: (text) => {
          const edit = removeVouch(text, login);
          return edit.result === "removed" ? { kind: "write", text: edit.text } : { kind: edit.result === "denounced" ? "denounced" : "unchanged" };
        },
        what: (_text, path, past) => `${past ? "removed" : "remove"} the line vouching for ${code(login)} from ${code(path)}`,
        byHand: (_text, path) => `remove the line vouching for ${code(login)} from ${code(path)}`,
        done: "unvouched",
        unchanged: "not-vouched",
        unchangedText: "not vouched for",
        commit: `Remove the vouch for @${login}\n\n${by("removed the vouch for")}`,
        title: `Remove the vouch for @${login}`,
        purpose: `to remove the vouch for ${code(login)}`,
        effect: (_text, path) => `removes the line vouching for ${code(login)} from ${code(path)}, so this list no longer admits them`,
      };
  }
}

export async function handleComment(gh: GitHubClient, input: CommandInput): Promise<CommandResult> {
  const { repo, event, dryRun } = input;
  const log = input.log ?? (() => {});
  const warnings: string[] = [];
  let verb: Verb | null = null;
  const done = (outcome: CommandOutcome, reason: string, check: CheckResult | null = null): CommandResult => {
    log(`${verb ? `/${verb}` : "Comment"}: ${outcome} (${reason})`);
    return { verb, outcome, reason, check, warnings };
  };

  // Cheap checks first: this runs on every comment in the repository.
  if (event.action !== "created") return done("ignored", "only new comments are read, not edited or deleted ones");
  const command = parseCommand(event.comment?.body);
  if (!command) return done("ignored", "not a /vouch, /denounce or /unvouch command");
  verb = command.kind === "invalid" ? command.verb : command.kind;
  const name = `\`/${verb}\``;

  const commenter = event.comment?.user?.login ?? "";
  const commentId = event.comment?.id;
  const number = event.issue?.number;
  if (!isLogin(commenter) || event.comment?.user?.type === "Bot") return done("ignored", `bots cannot use /${verb}`);
  if (event.sender?.login?.toLowerCase() !== commenter.toLowerCase()) {
    return done("ignored", "the event's sender is not the comment's author");
  }
  if (typeof commentId !== "number" || typeof number !== "number") return done("ignored", "the event has no comment or issue");

  // Ask GitHub, never author_association: only a direct permission check is authoritative.
  const permission = await gh.rest<{ permission?: string }>(
    "GET",
    `/repos/${repo}/collaborators/${encodeURIComponent(commenter)}/permission`,
    undefined,
    [403, 404],
  );
  if (permission.status !== 200 || !WRITE_PERMISSIONS.has(permission.data?.permission ?? "")) {
    // No reply: anyone can post a command, and answering would let them make the bot comment.
    return done("ignored", `@${commenter} does not have write access to ${repo}`);
  }

  // From here the commenter is a maintainer, so problems are worth a short reply.
  const reply = async (text: string) => {
    if (dryRun) return log(`Would reply: ${text}`);
    try {
      await gh.rest("POST", `/repos/${repo}/issues/${number}/comments`, { body: `@${commenter} ${text}` });
    } catch (error) {
      warnings.push(`Could not reply on #${number}: ${(error as Error).message}`);
    }
  };
  const refuse = async (reason: string, text: string) => {
    await reply(text);
    return done("refused", reason);
  };

  try {
    return await carryOut(command);
  } catch (error) {
    // Never anything that changes the pull request; tell the maintainer instead.
    const why = oneLine((error as Error).message);
    await reply(`Something went wrong, and ${name} may not have finished: ${why}`);
    return done("failed", `the command failed: ${why}`);
  }

  async function carryOut(command: Command): Promise<CommandResult> {
    const isPullRequest = event.issue?.pull_request != null;
    if (command.kind === "invalid") {
      return refuse(`/${command.verb} is not followed by what it takes`, `${USAGE[command.verb]} Nothing was changed.`);
    }
    if (command.target === null && !isPullRequest) {
      return refuse("bare /vouch on an issue", "On an issue, name the account to vouch for, like `/vouch @octocat`. Nothing was changed.");
    }

    const issueAuthor = event.issue?.user;
    if (command.target === null && isBotAccount(issueAuthor?.login ?? "", issueAuthor?.type ?? null)) {
      return refuse("the author is a bot", "Bots do not need vouching: the contributor check skips them. Nothing was changed.");
    }
    const named = command.target ?? issueAuthor?.login ?? "";
    if (!isLogin(named)) return refuse("no author to vouch for", "This pull request's author account no longer exists. Nothing was changed.");

    // A vouch can still be removed for an account that is gone, or never was a person.
    const user = await gh.rest<{ login?: string; type?: string }>("GET", `/users/${encodeURIComponent(named)}`, undefined, [404]);
    let login = named;
    if (user.status === 404 || !user.data?.login) {
      if (command.kind !== "unvouch") {
        return refuse(`no account named ${named}`, `There is no GitHub account named \`${named}\`. Nothing was changed.`);
      }
    } else if (user.data.type !== "User" && command.kind !== "unvouch") {
      const could = command.kind === "vouch" ? "vouched for" : "denounced";
      return refuse(`${named} is not a user account`, `\`${user.data.login}\` is not a personal account (it is a ${String(user.data.type).toLowerCase()}), so it cannot be ${could}. Nothing was changed.`);
    } else {
      login = user.data.login;
    }
    if (!isLogin(login)) return refuse(`unexpected login ${JSON.stringify(login)}`, "GitHub returned an unexpected username. Nothing was changed.");
    const change = changeFor(command, login, commenter, number!);

    let rules;
    try {
      rules = await loadRules(gh, repo, input.configPath);
    } catch (error) {
      await reply(`Could not read this project's rules (${input.configPath}), so nothing was changed: ${(error as Error).message}`);
      return done("failed", `could not read the rules: ${(error as Error).message}`);
    }
    if (!rules.config.ownList) {
      return refuse(
        "own_list is none",
        `This project's rules set \`own_list: none\`, so there is no trust list to change. Nothing was changed. ` +
          `To use ${name} from comments, set \`own_list\` to \`auto\` or a file path in \`${input.configPath}\`.`,
      );
    }
    const configured = rules.config.ownList.path;
    if (configured !== null && !isSafePath(configured)) {
      return refuse(`own_list path ${JSON.stringify(configured)} is not a plain file path`, `\`own_list\` in \`${input.configPath}\` is not a plain file path in this repository, so nothing was changed.`);
    }

    // Read, edit and write the list; on a conflict (another commit landed meanwhile), read it
    // again and try once more. If the default branch only takes pull requests, open one.
    let written: { path: string; text: string } | null = null;
    let unchanged: { path: string; text: string | null } | null = null;
    let lastError: GitHubError | Error | null = null;
    let path = configured ?? NEW_LIST_PATH;
    let listText: string | null = null;
    for (let attempt = 1; attempt <= 2 && !written && !unchanged; attempt++) {
      let current: ListFile;
      try {
        current = await readList(gh, repo, configured);
      } catch (error) {
        lastError = error as Error;
        break;
      }
      path = current.path;
      listText = current.text;
      const edit = change.apply(current.text);
      if (edit.kind === "denounced") {
        const tried = change.verb === "vouch" ? "does not overturn a denouncement" : "does not lift a denouncement";
        const want = change.verb === "vouch" ? "If you want to vouch for them" : "To lift it";
        return refuse(
          `${login} is denounced in ${path}`,
          `\`${login}\` is denounced in \`${path}\`, and ${name} ${tried}. Nothing was changed. ` +
            `${want}, remove their \`-\` line from \`${path}\` on the default branch first.`,
        );
      }
      if (edit.kind === "unchanged") {
        unchanged = { path, text: current.text };
        break;
      }
      if (dryRun) {
        log(`Would ${change.what(current.text, path)} (commit "${change.commit.split("\n", 1)[0]}")`);
        written = { path, text: edit.text };
        break;
      }
      const put = await writeList(gh, repo, { path, text: edit.text, sha: current.sha, message: change.commit });
      if (put.ok) written = { path, text: edit.text };
      else {
        lastError = put.error;
        if (isRuleViolation(put.error)) {
          log(`Writing ${path} on the default branch was refused by its rules (${put.error.message}); opening a pull request instead`);
          return propose(change, path, current.text);
        }
        // Only a conflict is worth a fresh read; a missing permission will not change.
        const conflict = put.error.status === 409 || put.error.status === 422;
        log(`Writing ${path} failed (${put.error.message})${conflict && attempt === 1 ? "; reading it again and retrying once" : ""}`);
        if (!conflict) break;
      }
    }

    if (!written && !unchanged) {
      await reply(writeFailureText(change, listText, path, lastError));
      return done("failed", `could not ${change.what(listText, path).replaceAll("`", "")}: ${lastError?.message ?? "unknown error"}`);
    }

    const result = (written ?? unchanged)!;
    if (!dryRun) {
      try {
        await gh.rest("POST", `/repos/${repo}/issues/comments/${commentId}/reactions`, { content: "+1" });
      } catch (error) {
        warnings.push(`Could not react to the /${change.verb} comment: ${(error as Error).message}`);
      }
    }
    const outcome = written ? change.done : change.unchanged;
    const reason = written
      ? `${dryRun ? "would " : ""}${change.what(listText, result.path, !dryRun).replaceAll("`", "")}, at @${commenter}'s request`
      : `${login} is ${change.unchangedText} in ${result.path}`;

    // Check the pull request again so its label and comment catch up (and, for a
    // denouncement, `on_denounced` applies). The list is passed in as written, since reading
    // it back right away might not see the new commit yet. Removing a vouch does not check
    // again: that could close a pull request the maintainer did not mean to.
    if (change.verb === "unvouch" || !isPullRequest || issueAuthor?.login?.toLowerCase() !== login.toLowerCase()) {
      return done(outcome, reason);
    }
    try {
      const { data } = await gh.rest<Record<string, unknown>>("GET", `/repos/${repo}/pulls/${number}`);
      const check = await runCheck(gh, {
        pr: pullRequestFromApi(repo, data),
        trigger: { action: change.verb === "vouch" ? "vouched" : "denounced", sender: commenter },
        configPath: input.configPath,
        dryRun,
        ownListText: result.text,
        log,
      });
      return done(outcome, `${reason}; check: ${check.status} (${check.reason})`, check);
    } catch (error) {
      warnings.push(`Changed the list, but checking #${number} again failed: ${(error as Error).message}`);
      return done(outcome, reason);
    }
  }

  /**
   * The default branch only takes changes through pull requests: commit the same change to
   * `pr-trust/<verb>-<login>` and open a pull request for a maintainer to merge. An open
   * pull request for the same command and login is reused instead of opening a second one.
   */
  async function propose(change: Change, path: string, listText: string | null): Promise<CommandResult> {
    const { login } = change;
    const branch = proposalBranch(change.verb, login);
    const lead = "The default branch only takes changes through pull requests";
    const open = await findOpenProposal(gh, repo, branch);
    if (open) {
      await reply(`${lead}, and #${open} ${change.purpose} is already open. Merge it to finish.`);
      return done("proposed", `pull request #${open} ${change.purpose.replaceAll("`", "")} is already open`);
    }

    const { data: info } = await gh.rest<{ default_branch?: string }>("GET", `/repos/${repo}`);
    const base = info?.default_branch;
    if (!base) throw new Error("could not find the default branch");
    const { data: ref } = await gh.rest<{ object?: { sha?: string } }>("GET", `/repos/${repo}/git/ref/heads/${encodePath(base)}`);
    const head = ref?.object?.sha;
    if (typeof head !== "string") throw new Error(`could not read the tip of ${base}`);

    // Start the branch from the default branch. One left over from an earlier, closed
    // proposal (no open pull request uses it, checked above) is moved back there.
    const created = await gh.rest("POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: head }, [403, 422]);
    const ours = created.status === 201;
    if (created.status === 403) {
      return cannotPropose(`could not create the branch ${branch}`, restError(created), change, listText, path, "branch");
    }
    if (!ours) {
      log(`Branch ${branch} already exists without an open pull request; resetting it to ${base}`);
      await gh.rest("PATCH", `/repos/${repo}/git/refs/heads/${encodePath(branch)}`, { sha: head, force: true });
    }
    const cleanUp = async () => {
      if (!ours) return;
      try {
        await gh.rest("DELETE", `/repos/${repo}/git/refs/heads/${encodePath(branch)}`, undefined, [404, 422]);
      } catch (error) {
        warnings.push(`Could not delete the branch ${branch}: ${(error as Error).message}`);
      }
    };

    try {
      const current = await readList(gh, repo, path, branch);
      const edit = change.apply(current.text);
      if (edit.kind !== "write") {
        const now = edit.kind === "denounced" ? "denounced" : change.unchangedText;
        throw new Error(`${path} changed meanwhile (${login} is now ${now} there); comment /${change.verb} again`);
      }
      listText = current.text;
      const put = await writeList(gh, repo, { path, text: edit.text, sha: current.sha, message: change.commit, branch });
      if (!put.ok) {
        await cleanUp();
        return cannotPropose(`could not commit to ${branch}`, put.error, change, listText, path, "branch");
      }

      const body =
        `@${commenter} asked for this with \`/${change.verb}\` in #${number}. Merging it ${change.effect(listText, path)}.\n\n` +
        `This pull request was opened by GitHub Actions, so it does not start other workflows. If required status ` +
        `checks are waiting, push an empty commit to \`${branch}\` or close and reopen this pull request to run them.\n`;
      const pull = await gh.rest<{ number?: number; message?: string }>(
        "POST",
        `/repos/${repo}/pulls`,
        { title: change.title, head: branch, base, body, maintainer_can_modify: true },
        [403, 422],
      );
      let opened = pull.status === 201 ? pull.data?.number : undefined;
      // Opened meanwhile by another run for the same login.
      if (opened === undefined && pull.status === 422) opened = (await findOpenProposal(gh, repo, branch)) ?? undefined;
      if (typeof opened !== "number") {
        await cleanUp();
        const error = restError(pull);
        return cannotPropose("could not open a pull request", error, change, listText, path, error.status === 403 ? "pull-request" : "retry");
      }
      const what = change.what(listText, path);
      await reply(`${lead}, so I opened #${opened} to ${what}. Merge it to finish.`);
      return done("proposed", `opened pull request #${opened} to ${what.replaceAll("`", "")}, since the default branch only takes pull requests`);
    } catch (error) {
      await cleanUp();
      throw error;
    }
  }

  async function cannotPropose(
    reason: string,
    error: GitHubError,
    change: Change,
    listText: string | null,
    path: string,
    blocked: "pull-request" | "branch" | "retry",
  ): Promise<CommandResult> {
    const hint = {
      "pull-request":
        `To let it, turn on "Allow GitHub Actions to create and approve pull requests" in the repository's Settings > Actions > General ` +
        `(and in the organization's settings, if it is greyed out there), and give the workflow \`pull-requests: write\`.`,
      branch: `Check that the workflow has \`contents: write\` and that your rules let it create and push to \`pr-trust/*\` branches.`,
      retry: "Try again later.",
    }[blocked];
    const again = change.verb === "unvouch" ? "" : `, and comment \`/${change.verb}\` again once it is merged`;
    await reply(
      `The default branch only takes changes through pull requests, and this workflow could not open one ` +
        `(GitHub said: ${error.message}), so nothing was changed. ${hint} ` +
        `Or ${change.byHand(listText, path)} in a pull request yourself${again}.`,
    );
    return done("failed", `${reason}: ${error.message}`);
  }
}

/** The branch a proposal goes on. `login` has passed `isLogin`. */
export function proposalBranch(verb: Verb, login: string): string {
  return `pr-trust/${verb}-${login.toLowerCase()}`;
}

/** The number of the open pull request from `branch` in this repository, if there is one. */
async function findOpenProposal(gh: GitHubClient, repo: string, branch: string): Promise<number | null> {
  const owner = repo.split("/")[0]!;
  const { data } = await gh.rest<{ number?: number }[]>(
    "GET",
    `/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=10`,
  );
  const found = Array.isArray(data) ? data.find((p) => typeof p.number === "number") : undefined;
  return found?.number ?? null;
}

type WriteResult = { ok: true } | { ok: false; error: GitHubError };

/** Writes the list through the Contents API, to the default branch unless `branch` is given. */
async function writeList(
  gh: GitHubClient,
  repo: string,
  file: { path: string; text: string; sha: string | null; message: string; branch?: string },
): Promise<WriteResult> {
  const put = await gh.rest<{ message?: string }>(
    "PUT",
    `/repos/${repo}/contents/${encodePath(file.path)}`,
    {
      message: file.message,
      content: Buffer.from(file.text, "utf8").toString("base64"),
      ...(file.sha ? { sha: file.sha } : {}),
      ...(file.branch ? { branch: file.branch } : {}),
    },
    [403, 404, 409, 422],
  );
  return put.status === 200 || put.status === 201 ? { ok: true } : { ok: false, error: restError(put) };
}

function restError(response: { status: number; data: unknown }): GitHubError {
  const message = (response.data as { message?: unknown } | null)?.message;
  return new GitHubError(`${response.status} ${typeof message === "string" ? oneLine(message) : ""}`.trim(), response.status);
}

/**
 * Whether a refused write was refused by branch protection or repository rules, as opposed
 * to a stale sha or a missing permission. Only these messages count, so an ordinary
 * conflict is still retried.
 */
export function isRuleViolation(error: GitHubError): boolean {
  return (
    (error.status === 403 || error.status === 409 || error.status === 422) &&
    /repository rule violations?|protected branch|must be made through a pull request|required status checks?/i.test(error.message)
  );
}

/** GitHub's messages can span several lines; replies keep them to one short sentence. */
export function oneLine(text: string, max = 200): string {
  const flat = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "")
    .map((l, i, all) => (i < all.length - 1 && !/[.:;!?]$/.test(l) ? `${l}.` : l))
    .join(" ")
    .replaceAll("`", "'");
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

type ListFile = { path: string; text: string | null; sha: string | null };

/**
 * The own list from the default branch (or `ref`) through the Contents API, with the blob
 * sha needed to update it. With `own_list: auto`, the first existing usual location, else
 * where a new list goes.
 */
async function readList(gh: GitHubClient, repo: string, configured: string | null, ref?: string): Promise<ListFile> {
  for (const path of configured ? [configured] : VOUCH_FILE_CANDIDATES) {
    const { status, data } = await gh.rest<{ type?: string; sha?: string; content?: string; encoding?: string }>(
      "GET",
      `/repos/${repo}/contents/${encodePath(path)}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`,
      undefined,
      [404],
    );
    if (status === 404) continue;
    if (data?.type !== "file" || typeof data.sha !== "string") throw new Error(`${path} is not a file`);
    if (data.encoding !== "base64" || typeof data.content !== "string") throw new Error(`${path} is too large to edit through the API`);
    return { path, text: Buffer.from(data.content, "base64").toString("utf8"), sha: data.sha };
  }
  return { path: configured ?? NEW_LIST_PATH, text: null, sha: null };
}

function isSafePath(path: string): boolean {
  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..") && !/[\0\\]/.test(path);
}

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/** What went wrong writing the list, and the same change to make by hand. */
function writeFailureText(change: Change, listText: string | null, path: string, error: Error | null): string {
  const status = error instanceof GitHubError ? error.status : null;
  const said = error ? ` (${status !== null ? "GitHub said" : "error"}: ${oneLine(error.message)})` : "";
  const what = change.what(listText, path);
  const could = `Could not ${what}${said}, so nothing was changed.`;
  const again = change.verb === "unvouch" ? "." : `, then comment \`/${change.verb}\` again to re-run the check.`;
  const byHand = `${change.byHand(listText, path)} on the default branch yourself${again}`;
  if (status === 403 || status === 404) {
    return `${could} The workflow's token cannot write to the repository: give the workflow \`permissions: contents: write\`, or ${byHand}`;
  }
  if (status === 409 || status === 422) {
    return `${could} The list kept changing while it was being written. Try again, or ${byHand}`;
  }
  return `${could} Try again, or ${byHand}`;
}
