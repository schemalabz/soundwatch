---
name: release
description: Release main to production. Checks CI, staging, disk and backup, drafts the GitHub release notes and Discord message, then moves the production branch, tags a CalVer version and confirms the sensors still report.
disable-model-invocation: true
argument-hint: "[dry-run]"
---

# Release

`main` deploys to staging. The `production` branch deploys to soundwatch.gr, and only this skill moves it. Adapted from OpenCouncil's `/release`.

With `dry-run`, do steps 1–4 and stop: nothing is pushed, tagged or published.

Shell state does not carry between commands, so set these again wherever you use them:

```bash
git fetch origin --tags --prune
SHA=$(git rev-parse origin/main)          # the commit being released; fix it once, reuse the value
LAST_TAG=$(git tag --list '20[0-9][0-9].[0-9]*' --sort=-version:refname | head -1)
RANGE="${LAST_TAG:-origin/production}..$SHA"   # what the notes cover; no tag yet = everything not yet live
```

Always name `origin/<branch>` or `$SHA`, never `HEAD` or a local branch: work happens in worktrees, and local `main` is often stale.

## 1. Is there something to release?

```bash
git log --oneline origin/production..$SHA   # what will be deployed
git log --oneline $RANGE                    # what will be announced
git log --oneline $SHA..origin/production   # hotfixes that main does not have
```

- **Both of the first two empty:** nothing to release. Stop.
- **Hotfixes listed:** stop, and rebase `main` onto `production` as below. Production only ever moves by fast-forward.
- **The second list is longer than the first:** something reached production without a tag. Tell the user which commits; the notes will cover them.

### Hotfixes: rebase main onto production

Show the user the hotfixes. Work in a throwaway worktree, since `main` may be checked out elsewhere:

```bash
OLD=$(git rev-parse origin/main)
git branch --list 'backup/main-pre-release-*' --format='%(refname:short)' | xargs -r git branch -D   # the previous release's
git branch backup/main-pre-release-$(date +%Y%m%d-%H%M%S) $OLD
DIR=$(mktemp -d)/rebase && git worktree add --detach "$DIR" $OLD
git -C "$DIR" rebase --rebase-merges origin/production
```

`--rebase-merges` keeps the merge commits but makes them again, so a conflict that was resolved inside one can come back. Check that the result is the same code a merge would give:

```bash
NEW=$(git -C "$DIR" rev-parse HEAD)
git diff --stat $(git merge-tree --write-tree $OLD origin/production) $NEW   # must be empty
```

If it is not empty, or the rebase or `merge-tree` hits a conflict, show the user the difference and agree on the result before going on. Then list the open PRs, whose authors will have to rebase:

```bash
gh pr list --repo schemalabz/soundwatch --base main --json number,title,author
```

**Ask before the force push, every time.** With `dry-run`, remove the worktree and stop here instead. The lease refuses the push if anyone moved `main` meanwhile:

```bash
git push --force-with-lease=main:$OLD origin $NEW:refs/heads/main
git worktree remove "$DIR"
```

This deploys staging again. Start over from the top with the new `$SHA`. Keep the backup branch until the next release. An open branch moves over with `git rebase --onto origin/main $OLD <branch>`.

## 2. Is it safe?

```bash
scripts/release-check.sh before $SHA
```

It checks CI on this exact commit, that staging runs it and stores readings, free disk, and that last night's backup restored. Stop on any `FAIL`, and say what failed.

Then read what this release does to the database and what a person has to do by hand:

```bash
git diff --stat origin/production..$SHA -- prisma/migrations scripts/timescale-objects.ts docker-compose.yml mosquitto Dockerfile*
gh pr list --repo schemalabz/soundwatch --state merged --base main --limit 50 --json number,title,mergeCommit,body
```

Of those PRs, take the ones whose merge commit is in `origin/production..$SHA`. After a hotfix rebase GitHub still reports the old commits, so use `origin/production..backup/main-pre-release-<timestamp>` for this list. Show the user:

- **Migrations:** what each one does in one line, and whether it rewrites or deletes data. They run on deploy and cannot be rolled back.
- **Rollup changes** in `timescale-objects.ts`: a changed definition is dropped and rebuilt, and history looks incomplete until it finishes.
- **Broker or `postgres` changes:** the container restarts. Sensors buffer and resend, so readings arrive late but are not lost.
- **Migrations and the running site:** the previous version keeps serving while the new one migrates. A migration that drops or renames something it still reads breaks the site: stop, and split it over two releases.
- **New environment variables** the website or the ingester reads: production needs them set in Coolify, on `soundwatch-web` or `soundwatch-ingester`, before the release.
- **Manual steps** from the PR descriptions ("Before merge", "After the production deploy"). Unticked "before" steps stop the release.

If anything touches existing data, take a fresh backup and copy it off the server before step 5:

```bash
scripts/prod-backup.sh run && scripts/prod-backup.sh fetch
```

## 3. Version and contributors

The version is `YYYY.M.N`. N starts at 1 and resets each month.

```bash
PREFIX=$(date +%Y.%-m)
N=$(git tag --list "$PREFIX.*" --sort=-version:refname | head -1 | awk -F. '{print $3}')
VERSION="$PREFIX.$(( ${N:-0} + 1 ))"
```

Ask GitHub who wrote the commits, since a commit subject does not name everyone:

```bash
gh api "repos/schemalabz/soundwatch/compare/$(git rev-parse "${RANGE%%..*}^{commit}")...$SHA" --paginate \
  -q '.commits[] | "\(.author.login // .commit.author.email) <- \(.committer.login // .commit.committer.email)"' | sort | uniq -c
```

The counts must add up to `git rev-list --count $RANGE`. Never mention a bot, `claude` or `web-flow`: credit the person who committed or opened the PR instead. For a bare email, look up the PR with `gh api repos/schemalabz/soundwatch/commits/<sha>/pulls`. Ask the user if a person is still unknown; never guess a username.

## 4. Write the notes

Read `git diff $RANGE`, not only the commit messages: messages understate and mislabel. Then write both texts from their templates:

1. [GitHub release notes](templates/github-release.md)
2. [Discord message](templates/discord.md)

Do not claim a measurement is more accurate, calibrated or complete unless a PR in the range shows the evidence.

Show the user both texts, the version, the findings from step 2 and the manual steps. **Wait for a clear yes.** With `dry-run`, stop here.

## 5. Release

Fetch again. If `origin/main` is no longer `$SHA`, tell the user what arrived; release the checked `$SHA`, or go back to step 1.

```bash
git push origin $SHA:refs/heads/production   # Coolify deploys on this push
```

If the push is rejected, stop. Production has a commit that main does not: go back to step 1. Never force push `production`.

If the permission layer blocks a command, do not work around it. Say what is done, and give the user the remaining commands.

## 6. Did it land?

A deploy takes several minutes. Repeat until it passes, for up to 20 minutes:

```bash
scripts/release-check.sh after $SHA
```

If it does not pass, tell the user straight away: no tag and no release. Readings are safe while the ingester is down for a short time, because the broker keeps them. To go back, redeploy the previous version from the Deployments page of `soundwatch-web` and `soundwatch-ingester` in Coolify, but only if this release had no migration. With a migration, fix forward.

Once it passes, tag that commit and publish:

```bash
git tag -a $VERSION $SHA -m "Release $VERSION" && git push origin refs/tags/$VERSION
gh release create $VERSION --repo schemalabz/soundwatch --verify-tag --title "$VERSION" --notes-file <file>
```

Give the user the Discord message to post, and the manual steps that are due now. Do not run a step that changes production data without its own yes.
