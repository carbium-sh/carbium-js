#!/usr/bin/env bash
# The leak check against planted cases, one line each: a clean git history and a clean .vsix pass, every planted one is
# refused for its own reason, and no planted value is printed. The values are put together here, so that this file does
# not match itself.
set -euo pipefail

check="$(cd "$(dirname "$0")" && pwd)/leak-check.sh"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export LEAK_CHECK_EXTRA=/dev/null HOME="$work" GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
cd "$work"
failed=0

expect() { # expect <exit code> <case> <text in the output> <value that must not be printed, or empty> <arguments>
  local want=$1 name=$2 says=$3 value=$4 got=0 out
  shift 4
  out=$("$check" "$@" 2>&1) || got=$?
  if [ "$got" = "$want" ] && [[ $out == *"$says"* ]] && { [ -z "$value" ] || [[ $out != *"$value"* ]]; }; then
    echo "ok    exit $got  $name"
  else
    echo "FAIL  exit $got, want $want with '$says'  $name"; failed=1
  fi
}

x=AbCdEfGh1234567890AbCdEfGh1234567890abcdefg   # 43 characters
c=carbium
declare -A shared=(
  ["service key"]="c_serv""_$x"
  ["account key"]="c_acct""_$x"
  ["webhook secret"]="whsec""_$x"
  ["key in a URL"]="https://services.$c.sh/?api-key""=$x"
  ["private address 10/8"]="10"".1.2.3"
  ["private address 192.168/16"]="192"".168.1.2"
  ["private address 172.16/12"]="172"".16.1.2"
  ["private address 100.64/10"]="100"".64.1.2"
  ["private IPv6 address"]="fd12"":3456::1"
  ["internal host name"]="internal.$c"".sh"
)
declare -A packed=(
  ["key in a WebSocket protocol"]="api-key"".$x"
  ["private key block"]="-----BEGIN"" PRIVATE KEY-----"
  ["RSA private key block"]="-----BEGIN"" RSA PRIVATE KEY-----"
  ["GitHub classic token"]="ghp""_$x"
  ["GitHub app token"]="ghs""_$x"
  ["GitHub OAuth token"]="gho""_$x"
  ["GitHub user token"]="ghu""_$x"
  ["GitHub refresh token"]="ghr""_$x"
  ["GitHub fine-grained token"]="github""_pat_$x"
  ["npm token"]="npm""_${x:0:36}"
  ["Open VSX token"]="ovsxat""_$x"
  ["Open VSX token, older form"]="ovsxat""_123e4567-e89b-12d3-a456-426614174000"
  ["Open VSX trusted publishing token"]="ovsxtp""_$x"
  ["Open VSX app token"]="ovsxap""_$x"
  ["Open VSX p token"]="ovsxp""_$x"
  ["home folder path"]="file:///home""/someone/work/bundle.js"
)
clean="GET https://services.$c.sh and https://$c.sh/home/start with api-key=<key> from 8.8.8.8"

# git history: one commit on a clean one
repo() { rm -rf repo && git init -q repo && echo "$clean" >repo/README.md && git -C repo add . && git -C repo commit -qm clean; }
commit() { git -C repo add -Af . && git -C repo commit -q --allow-empty -m "${1:-more}"; }
in_repo() { cd repo; expect "$@"; cd ..; }

echo "git history"
repo; in_repo 0 "clean" "leak-check: clean" ""
for name in "${!shared[@]}"; do
  v=${shared[$name]}
  repo; printf 'one\n%s\n' "$v" >repo/a.txt; commit; in_repo 1 "$name" "a.txt: line 2" "$v" HEAD
done
repo; echo "${shared["service key"]}" >repo/a.txt; commit; git -C repo rm -q a.txt; commit
in_repo 1 "a key in an older commit" "a.txt: line 1" "${shared["service key"]}" HEAD
for f in CLAUDE.md CLAUDE.local.md NEXT.md .claude/a wiki/a packages/x/wiki/a; do
  repo; mkdir -p "repo/$(dirname "$f")"; echo a >"repo/$f"; commit; in_repo 1 "path $f" "internal path: $f" "" HEAD
done
repo; echo a >"repo/${shared["service key"]}"; commit; in_repo 1 "a key in a path name" "a path name carries" "" HEAD
repo; mkdir -p repo/wiki; echo a >"repo/wiki/${shared["service key"]}"; commit
in_repo 1 "a key in the name of an internal path" "a path name carries" "${shared["service key"]}" HEAD
echo 'zzsecret[0-9]+' >extra; printf '%s' '(' >broken
repo; echo zzsecret1 >repo/a.txt; commit; LEAK_CHECK_EXTRA=$work/extra in_repo 1 "a pattern of the maintainer's own file" "a.txt: line 1" "zzsecret1" HEAD
LEAK_CHECK_EXTRA=$work/broken in_repo 2 "a pattern that does not compile" "does not compile" "" HEAD
repo; commit "${shared["service key"]}"; in_repo 1 "a key in a commit message" "message or author line" "${shared["service key"]}" HEAD
repo; git -C repo tag -am "${shared["service key"]}" t1; in_repo 1 "a key in a tag message" "tag t1" "${shared["service key"]}" t1

# a packed extension: python's zipfile, as no zip tool is needed to run the check itself
pack() { (cd vsix && python3 -m zipfile -c ../a.vsix extension.vsixmanifest '[Content_Types].xml' extension); }
vsix() {
  rm -rf vsix a.vsix; mkdir -p vsix/extension/dist vsix/extension/media
  echo '<PackageManifest/>' >vsix/extension.vsixmanifest; echo '<Types/>' >'vsix/[Content_Types].xml'
  echo '{"name":"carbium"}' >vsix/extension/package.json; echo "$clean" >vsix/extension/README.md
  echo 'const testing="/home/"+user,p="api-key."+key;' >vsix/extension/dist/extension.js; echo '<svg/>' >vsix/extension/media/mark.svg
}

echo ".vsix"
vsix; pack; expect 0 "clean" "leak-check: clean" "" --vsix a.vsix
for name in "${!shared[@]}" "${!packed[@]}"; do
  v=${shared[$name]:-${packed[$name]:-}}
  vsix; printf 'one\nvar a="%s";\n' "$v" >vsix/extension/dist/extension.js; pack
  expect 1 "$name" "extension/dist/extension.js: line 2" "$v" --vsix a.vsix
done
for f in .env .env.local dist/extension.js.map dist/addon.node src/a.ts SRC/a.ts test/a.js node_modules/ws/index.js \
  CLAUDE.md .claude/a NEXT.md wiki/a; do
  vsix; mkdir -p "$(dirname "vsix/extension/$f")"; echo a >"vsix/extension/$f"; pack
  expect 1 "path $f" "path that does not belong: extension/$f" "" --vsix a.vsix
done
vsix; echo a >"vsix/extension/${shared["service key"]}"; pack; expect 1 "a key in a path name" "a path name carries" "${shared["service key"]}" --vsix a.vsix
vsix; mkdir -p vsix/extension/src; echo a >"vsix/extension/src/${shared["service key"]}.js"; pack
expect 1 "a key in the name of a path that does not belong" "a path name carries" "${shared["service key"]}" --vsix a.vsix
for f in extension.vsixmanifest extension/README.md; do
  vsix; echo "${shared["service key"]}" >>"vsix/$f"; pack; expect 1 "a key in $f" "$f: line" "${shared["service key"]}" --vsix a.vsix
done
vsix; pack; python3 -c 'import zipfile; i = zipfile.ZipInfo("extension/link"); i.create_system = 3; i.external_attr = 0o120777 << 16; zipfile.ZipFile("a.vsix", "a").writestr(i, "/etc/hostname")'
expect 1 "a link" "not a readable plain file: extension/link" "" --vsix a.vsix
vsix; pack; python3 -c 'import zipfile
zipfile.ZipFile("a.vsix", "a").writestr("extension/a.txt", "whole")
b = open("a.vsix", "rb").read(); assert b"whole" in b; open("a.vsix", "wb").write(b.replace(b"whole", b"broke"))'
expect 2 "a damaged file" "cannot unpack" "" --vsix a.vsix
vsix; pack; (cd vsix && python3 -W ignore -c 'import zipfile; zipfile.ZipFile("../a.vsix", "a").write("extension/README.md")')
expect 1 "a file packed twice" "packed twice: extension/README.md" "" --vsix a.vsix
echo a >a.vsix; expect 2 "not a zip" "cannot list" "" --vsix a.vsix
expect 2 "no such file" "--vsix takes one file" "" --vsix none.vsix

[ "$failed" -eq 0 ] && echo "leak-check-test: all as expected"
exit "$failed"
