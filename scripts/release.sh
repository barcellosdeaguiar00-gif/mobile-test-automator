#!/usr/bin/env bash
# Prepares a release: tags a commit that contains dist/, which main does not track
# but `uses: <repo>@v1` needs. Builds origin/main in a temporary worktree.
# Pushes nothing; prints the command that publishes the tags.
set -euo pipefail

version="${1:-}"
if ! [[ "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "usage: scripts/release.sh vX.Y.Z" >&2
  exit 1
fi
major="${version%%.*}"

git fetch --quiet --tags --force origin main
if git rev-parse --quiet --verify "refs/tags/$version" >/dev/null; then
  echo "error: tag $version already exists" >&2
  exit 1
fi

worktree="$(mktemp -d)"
trap 'git worktree remove --force "$worktree"' EXIT
git worktree add --quiet --detach "$worktree" FETCH_HEAD

(
  cd "$worktree"
  npm ci
  npm version "$version" --no-git-tag-version --allow-same-version
  npm run build
  npm test
  git add package.json package-lock.json
  git add --force dist
  git commit --quiet --message "Release $version"
  git tag --annotate --message "$version" "$version"
  git tag --annotate --force --message "$major -> $version" "$major"
)

echo
echo "Tagged $version and $major at $(git rev-parse --short "$version^{commit}"). To publish:"
echo "  git push --atomic origin $version +$major"
