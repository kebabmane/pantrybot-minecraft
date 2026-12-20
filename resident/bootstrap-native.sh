#!/bin/sh
# Populate the isolated build stage exclusively from the public, pinned source manifest.
set -eu
umask 022
manifest=/pilot/resident/native-lock.json
stack=/pilot/stack
mkdir -p "$stack"
node - "$manifest" <<'NODE' > /pilot/native-sources.tsv
const fs = require('node:fs');
const lock = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const names = ['minecraft-data', 'mineflayer', 'node-minecraft-protocol', 'prismarine-chunk', 'prismarine-item', 'prismarine-physics'];
if (lock.schema !== 1 || lock.minecraft_version !== '26.3' || lock.protocol !== 777 ||
    !Array.isArray(lock.sources) || lock.sources.length !== names.length) throw Error('Unexpected native manifest');
for (let i = 0; i < names.length; i++) {
  const s = lock.sources[i];
  if (s.name !== names[i] || s.url !== `https://github.com/Misty4119/${s.name}.git` ||
      !/^[0-9a-f]{40}$/.test(s.commit) ||
      s.patch !== (s.name === 'mineflayer' ? 'native-mineflayer.patch' : undefined)) {
    throw Error(`Invalid source entry at index ${i}`);
  }
  console.log(`${s.name}\t${s.url}\t${s.commit}\t${s.patch || '-'}`);
}
NODE
while IFS="$(printf '\t')" read -r name url commit overlay; do
  printf 'Fetching %s at %s\n' "$name" "$commit"
  git init -q "$stack/$name"
  git -C "$stack/$name" remote add origin "$url"
  git -C "$stack/$name" fetch -q --depth=1 origin "$commit"
  git -C "$stack/$name" checkout -q --detach "$commit"
  test "$(git -C "$stack/$name" rev-parse HEAD)" = "$commit"
  if [ "$overlay" != '-' ]; then
    git -C "$stack/$name" apply --check "/pilot/resident/$overlay"
    git -C "$stack/$name" apply "/pilot/resident/$overlay"
    git -C "$stack/$name" diff --exit-code -- lib/plugins/entities.js lib/plugins/inventory.js >/dev/null && {
      printf 'Overlay did not change native sources\n' >&2
      exit 1
    }
  fi
done < /pilot/native-sources.tsv
rm /pilot/native-sources.tsv
# Never ship Git metadata or use a host checkout as native source.
for name in minecraft-data mineflayer node-minecraft-protocol prismarine-chunk prismarine-item prismarine-physics; do
  rm -rf "$stack/$name/.git"
done
